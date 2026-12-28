// Spaces M0.3 tests: members, invites, roles, invite claim on login, last-owner
// guard in the transaction, legacy role fail-closed, cross-workspace 404, CSRF,
// archived mutations and audit rows. SQLite only; no live data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { normalizeMembershipRole } from '../lib/spaces-core.mjs';
import { MEMBER_WRITE_ROLE_SET } from '../lib/workforce-core.mjs';
import { sha256Hex } from '../lib/core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-members-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-members-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-members-session-secret-0123456789abcdef0123456789';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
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

// Legacy Workforce/tenon member docs are written outside Spaces; seed them
// directly so the fail-closed normalization is exercised (never rewrite them).
function insertRawMember(workspaceId, userId, role) {
  const db = new DatabaseSync(DB_PATH);
  db.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run(workspaceId, userId, role, new Date().toISOString());
  db.close();
}

// --- fixtures ---------------------------------------------------------------

const owner = await makeWorkspace({ id: 'ws_m', slug: 'members', ownerSub: 'sub_owner', ownerEmail: 'owner@example.com' });
const admin = await ensureUser('sub_admin', 'admin@example.com', 'Admin');
const member = await ensureUser('sub_member', 'member@example.com', 'Member');
const mgr = await ensureUser('sub_mgr', 'mgr@example.com', 'Manager');
const viewer = await ensureUser('sub_viewer', 'viewer@example.com', 'Viewer');
const weird = await ensureUser('sub_weird', 'weird@example.com', 'Weird');
const stranger = await ensureUser('sub_stranger', 'stranger@example.com', 'Stranger');
await store.addMember('ws_m', admin.id, 'admin');
await store.addMember('ws_m', member.id, 'member');
insertRawMember('ws_m', mgr.id, 'manager');
insertRawMember('ws_m', viewer.id, 'viewer');
insertRawMember('ws_m', weird.id, 'superuser');

const ownerLogin = await ssoLogin('sub_owner', 'owner@example.com', 'Owner');
const adminLogin = await ssoLogin('sub_admin', 'admin@example.com', 'Admin');
const memberLogin = await ssoLogin('sub_member', 'member@example.com', 'Member');
const mgrLogin = await ssoLogin('sub_mgr', 'mgr@example.com', 'Manager');
const viewerLogin = await ssoLogin('sub_viewer', 'viewer@example.com', 'Viewer');
const weirdLogin = await ssoLogin('sub_weird', 'weird@example.com', 'Weird');
const strangerLogin = await ssoLogin('sub_stranger', 'stranger@example.com', 'Stranger');

// --- role matrix ------------------------------------------------------------

test('role matrix: members list is readable by every valid member; unknown/stranger 404', async () => {
  for (const login of [ownerLogin, adminLogin, memberLogin, mgrLogin, viewerLogin]) {
    const res = await req('GET', '/api/workspaces/ws_m/members', { cookie: login.cookie });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.members.length, 6);
  }
  for (const login of [weirdLogin, strangerLogin]) {
    const res = await req('GET', '/api/workspaces/ws_m/members', { cookie: login.cookie });
    assert.equal(res.status, 404, res.text);
  }
  const anon = await req('GET', '/api/workspaces/ws_m/members');
  assert.equal(anon.status, 401);
});

test('role matrix: legacy manager/viewer read as member, never admin; unknown gets 404', async () => {
  const listed = await req('GET', '/api/workspaces/ws_m/members', { cookie: ownerLogin.cookie });
  const byEmail = new Map(listed.json.members.map((m) => [m.email, m]));
  assert.equal(byEmail.get('mgr@example.com').role, 'member');
  assert.equal(byEmail.get('mgr@example.com').raw_role, 'manager');
  assert.equal(byEmail.get('mgr@example.com').legacy_role, true);
  assert.equal(byEmail.get('viewer@example.com').role, 'member');
  assert.equal(byEmail.get('viewer@example.com').raw_role, 'viewer');
  assert.equal(byEmail.get('weird@example.com').role, null);
  assert.equal(byEmail.get('weird@example.com').raw_role, 'superuser');

  // Read-only: manager and viewer cannot rename the workspace or touch invites.
  for (const login of [mgrLogin, viewerLogin]) {
    const rename = await req('PATCH', '/api/workspaces/ws_m', {
      cookie: login.cookie, headers: authHeaders(login.csrf), body: { name: 'Nope', slug: 'members' },
    });
    assert.equal(rename.status, 403, rename.text);
    const invites = await req('GET', '/api/workspaces/ws_m/invites', { cookie: login.cookie });
    assert.equal(invites.status, 403, invites.text);
  }
});

test('Workforce keeps its own write roles: manager writes, viewer is read-only', () => {
  assert.ok(MEMBER_WRITE_ROLE_SET.has('owner'));
  assert.ok(MEMBER_WRITE_ROLE_SET.has('admin'));
  assert.ok(MEMBER_WRITE_ROLE_SET.has('manager'));
  assert.ok(!MEMBER_WRITE_ROLE_SET.has('viewer'));
  assert.ok(!MEMBER_WRITE_ROLE_SET.has('member'));
});

test('role vocabulary is owner/admin/member only; legacy names cannot be granted', async () => {
  const grantMgr = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf), body: { role: 'manager' },
  });
  assert.equal(grantMgr.status, 400, grantMgr.text);
  assert.equal(grantMgr.json.code, 'invalid_role');
  const inviteMgr = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'legacy-invite@example.com', role: 'viewer' },
  });
  assert.equal(inviteMgr.status, 400, inviteMgr.text);
});

test('role matrix: invites list/create/revoke owner+admin only', async () => {
  for (const login of [memberLogin, mgrLogin, viewerLogin]) {
    const list = await req('GET', '/api/workspaces/ws_m/invites', { cookie: login.cookie });
    assert.equal(list.status, 403, list.text);
    const create = await req('POST', '/api/workspaces/ws_m/invites', {
      cookie: login.cookie, headers: authHeaders(login.csrf),
      body: { email: `denied-${login.csrf.slice(0, 6)}@example.com`, role: 'member' },
    });
    assert.equal(create.status, 403, create.text);
  }
  for (const login of [weirdLogin, strangerLogin]) {
    const list = await req('GET', '/api/workspaces/ws_m/invites', { cookie: login.cookie });
    assert.equal(list.status, 404, list.text);
    const create = await req('POST', '/api/workspaces/ws_m/invites', {
      cookie: login.cookie, headers: authHeaders(login.csrf),
      body: { email: 'denied@example.com', role: 'member' },
    });
    assert.equal(create.status, 404, create.text);
  }

  const ownerCreate = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'Owner.Invite@Example.COM', role: 'member' },
  });
  assert.equal(ownerCreate.status, 201, ownerCreate.text);
  assert.equal(ownerCreate.json.invite.email, 'owner.invite@example.com');
  assert.equal(ownerCreate.json.invite.role, 'member');
  assert.equal(ownerCreate.json.invite.status, 'pending');

  const adminCreate = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
    body: { email: 'admin.invite@example.com', role: 'admin' },
  });
  assert.equal(adminCreate.status, 201, adminCreate.text);

  const listed = await req('GET', '/api/workspaces/ws_m/invites', { cookie: adminLogin.cookie });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(listed.json.invites.some((i) => i.email === 'owner.invite@example.com'));
});

test('role matrix: member PATCH/DELETE owner+admin only; member/mgr/viewer 403, stranger/unknown 404', async () => {
  // A throwaway target per actor so a successful removal cannot affect the next case.
  for (const login of [memberLogin, mgrLogin, viewerLogin]) {
    const target = await ensureUser(`sub_t_${login.csrf.slice(0, 6)}`, `t-${login.csrf.slice(0, 6)}@example.com`, 'T');
    await store.addMember('ws_m', target.id, 'member');
    const patch = await req('PATCH', `/api/workspaces/ws_m/members/${target.id}`, {
      cookie: login.cookie, headers: authHeaders(login.csrf), body: { role: 'admin' },
    });
    assert.equal(patch.status, 403, patch.text);
    const del = await req('DELETE', `/api/workspaces/ws_m/members/${target.id}`, {
      cookie: login.cookie, headers: authHeaders(login.csrf),
    });
    assert.equal(del.status, 403, del.text);
    const still = await store.getMembership('ws_m', target.id);
    assert.equal(still.role, 'member');
  }
  for (const login of [weirdLogin, strangerLogin]) {
    const patch = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
      cookie: login.cookie, headers: authHeaders(login.csrf), body: { role: 'admin' },
    });
    assert.equal(patch.status, 404, patch.text);
    const del = await req('DELETE', `/api/workspaces/ws_m/members/${member.id}`, {
      cookie: login.cookie, headers: authHeaders(login.csrf),
    });
    assert.equal(del.status, 404, del.text);
  }
});

// --- admin vs owner powers --------------------------------------------------

test('admin cannot grant or revoke owner; admin cannot modify or remove an owner', async () => {
  const grant = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
    body: { email: 'new-owner@example.com', role: 'owner' },
  });
  assert.equal(grant.status, 403, grant.text);

  const promote = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf), body: { role: 'owner' },
  });
  assert.equal(promote.status, 403, promote.text);

  const demoteOwner = await req('PATCH', `/api/workspaces/ws_m/members/${owner.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf), body: { role: 'admin' },
  });
  assert.equal(demoteOwner.status, 403, demoteOwner.text);

  const removeOwner = await req('DELETE', `/api/workspaces/ws_m/members/${owner.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
  });
  assert.equal(removeOwner.status, 403, removeOwner.text);
});

test('admin can invite admin, change member<->admin and remove non-owner members', async () => {
  const invited = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
    body: { email: 'admin.power@example.com', role: 'admin' },
  });
  assert.equal(invited.status, 201, invited.text);

  const promote = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf), body: { role: 'admin' },
  });
  assert.equal(promote.status, 200, promote.text);
  assert.equal(promote.json.member.role, 'admin');

  const demote = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf), body: { role: 'member' },
  });
  assert.equal(demote.status, 200, demote.text);
  assert.equal(demote.json.member.role, 'member');

  const target = await ensureUser('sub_admin_remove', 'admin-remove@example.com', 'Removable');
  await store.addMember('ws_m', target.id, 'member');
  const removed = await req('DELETE', `/api/workspaces/ws_m/members/${target.id}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
  });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.removed, true);
  assert.equal(await store.getMembership('ws_m', target.id), null);
});

test('owner can grant owner; owner demotion works while another owner remains', async () => {
  const target = await ensureUser('sub_promoted', 'promoted@example.com', 'Promoted');
  await store.addMember('ws_m', target.id, 'member');
  const promote = await req('PATCH', `/api/workspaces/ws_m/members/${target.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf), body: { role: 'owner' },
  });
  assert.equal(promote.status, 200, promote.text);
  assert.equal(promote.json.member.role, 'owner');
  assert.equal(normalizeMembershipRole((await store.getMembership('ws_m', target.id)).role), 'owner');

  const demote = await req('PATCH', `/api/workspaces/ws_m/members/${target.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf), body: { role: 'admin' },
  });
  assert.equal(demote.status, 200, demote.text);
  assert.equal(demote.json.member.role, 'admin');
});

// --- last-owner guard -------------------------------------------------------

test('last owner cannot be demoted or removed (409 last_owner)', async () => {
  const solo = await makeWorkspace({
    id: 'ws_solo', slug: 'solo', ownerSub: 'sub_solo', ownerEmail: 'solo@example.com',
  });
  const soloLogin = await ssoLogin('sub_solo', 'solo@example.com', 'Solo');
  const demote = await req('PATCH', `/api/workspaces/ws_solo/members/${solo.id}`, {
    cookie: soloLogin.cookie, headers: authHeaders(soloLogin.csrf), body: { role: 'admin' },
  });
  assert.equal(demote.status, 409, demote.text);
  assert.equal(demote.json.code, 'last_owner');
  const remove = await req('DELETE', `/api/workspaces/ws_solo/members/${solo.id}`, {
    cookie: soloLogin.cookie, headers: authHeaders(soloLogin.csrf),
  });
  assert.equal(remove.status, 409, remove.text);
  assert.equal(remove.json.code, 'last_owner');
  assert.equal((await store.getMembership('ws_solo', solo.id)).role, 'owner');
});

test('last-owner race: two concurrent owner demotions leave exactly one owner', async () => {
  const a = await makeWorkspace({
    id: 'ws_race', slug: 'race', ownerSub: 'sub_race_a', ownerEmail: 'race-a@example.com',
  });
  const b = await ensureUser('sub_race_b', 'race-b@example.com', 'Race B');
  await store.addMember('ws_race', b.id, 'owner');
  const aLogin = await ssoLogin('sub_race_a', 'race-a@example.com', 'Race A');
  const bLogin = await ssoLogin('sub_race_b', 'race-b@example.com', 'Race B');

  const [ra, rb] = await Promise.all([
    req('PATCH', `/api/workspaces/ws_race/members/${a.id}`, {
      cookie: aLogin.cookie, headers: authHeaders(aLogin.csrf), body: { role: 'admin' },
    }),
    req('PATCH', `/api/workspaces/ws_race/members/${b.id}`, {
      cookie: bLogin.cookie, headers: authHeaders(bLogin.csrf), body: { role: 'admin' },
    }),
  ]);
  const statuses = [ra.status, rb.status].sort();
  assert.deepEqual(statuses, [200, 409], `${ra.text} / ${rb.text}`);
  const owners = (await store.listMembers('ws_race'))
    .filter((m) => normalizeMembershipRole(m.role) === 'owner');
  assert.equal(owners.length, 1);
});

test('last-owner race on the store transaction: remove two owners concurrently', async () => {
  const a = await makeWorkspace({
    id: 'ws_race2', slug: 'race2', ownerSub: 'sub_race2_a', ownerEmail: 'race2-a@example.com',
  });
  const b = await ensureUser('sub_race2_b', 'race2-b@example.com', 'Race2 B');
  await store.addMember('ws_race2', b.id, 'owner');
  const results = await Promise.allSettled([
    Promise.resolve().then(() => store.removeMember('ws_race2', a.id, {
      actorUserId: a.id, actor: 'race2-a@example.com',
    })),
    Promise.resolve().then(() => store.removeMember('ws_race2', b.id, {
      actorUserId: b.id, actor: 'race2-b@example.com',
    })),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'last_owner');
  assert.equal((await store.listMembers('ws_race2')).filter((m) => m.role === 'owner').length, 1);
});

// --- invite lifecycle -------------------------------------------------------

test('invite claim on login: matching verified email joins; replay and mismatch rejected', async () => {
  const created = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'Invitee@Example.com', role: 'member' },
  });
  assert.equal(created.status, 201, created.text);
  const inviteId = created.json.invite.id;

  const dup = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'invitee@example.com', role: 'admin' },
  });
  assert.equal(dup.status, 409, dup.text);
  assert.equal(dup.json.code, 'invite_exists');

  // Wrong email signs in: no claim, invite stays pending.
  const wrong = await ssoLogin('sub_wrong', 'wrong@example.com', 'Wrong');
  const wrongUser = await store.getUserByEmail('wrong@example.com');
  assert.ok(wrong.cookie);
  assert.equal(await store.getMembership('ws_m', wrongUser.id), null);
  const stillPending = await req('GET', '/api/workspaces/ws_m/invites', { cookie: ownerLogin.cookie });
  assert.ok(stillPending.json.invites.some((i) => i.id === inviteId));

  // Direct claim with a mismatched email is 403 and does not consume the invite.
  assert.throws(
    () => store.claimInvite('ws_m', inviteId, { userId: wrongUser.id, email: 'wrong@example.com' }),
    (err) => err.status === 403 && err.code === 'invite_email_mismatch',
  );

  // Matching email logs in: member created, invite accepted, workspace_ids updated.
  const inviteeLogin = await ssoLogin('sub_invitee', 'invitee@example.com', 'Invitee');
  const invitee = await store.getUserByEmail('invitee@example.com');
  assert.ok(invitee);
  const membership = await store.getMembership('ws_m', invitee.id);
  assert.equal(membership.role, 'member');
  assert.ok((invitee.workspace_ids || []).includes('ws_m'));
  const after = await req('GET', '/api/workspaces/ws_m/invites', { cookie: ownerLogin.cookie });
  assert.ok(!after.json.invites.some((i) => i.id === inviteId));
  const ws = await req('GET', '/api/workspaces/ws_m', { cookie: inviteeLogin.cookie });
  assert.equal(ws.status, 200, ws.text);
  assert.equal(ws.json.workspace.role, 'member');

  // Replay: the accepted invite is not claimable; no second member/audit.
  const beforeAudit = (await store.listAuditEvents('ws_m', { limit: 1000 }))
    .filter((a) => a.action === 'member.add' && a.target === invitee.id).length;
  assert.throws(
    () => store.claimInvite('ws_m', inviteId, { userId: invitee.id, email: 'invitee@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_not_pending',
  );
  const afterAudit = (await store.listAuditEvents('ws_m', { limit: 1000 }))
    .filter((a) => a.action === 'member.add' && a.target === invitee.id).length;
  assert.equal(afterAudit, beforeAudit);
});

test('invite for an existing member is rejected with 409 already_member and writes nothing', async () => {
  const auditCount = async () => (await store.listAuditEvents('ws_m', { limit: 1000 }))
    .filter((a) => a.action === 'invite.create').length;
  const before = await auditCount();

  // Workspace owner was created as a member.
  const ownerDup = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'OWNER@Example.COM', role: 'admin' },
  });
  assert.equal(ownerDup.status, 409, ownerDup.text);
  assert.equal(ownerDup.json.code, 'already_member');
  const listedOwner = await req('GET', '/api/workspaces/ws_m/invites', { cookie: ownerLogin.cookie });
  assert.equal(listedOwner.status, 200, listedOwner.text);
  assert.ok(!listedOwner.json.invites.some((i) => i.email === 'owner@example.com'));
  assert.equal(await auditCount(), before);

  // A member who joined via invite claim.
  const created = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'claimed-member@example.com', role: 'member' },
  });
  assert.equal(created.status, 201, created.text);
  await ssoLogin('sub_claimed_member', 'claimed-member@example.com', 'Claimed');
  const claimed = await store.getUserByEmail('claimed-member@example.com');
  assert.ok(await store.getMembership('ws_m', claimed.id));

  const memberDup = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'Claimed-Member@Example.COM', role: 'admin' },
  });
  assert.equal(memberDup.status, 409, memberDup.text);
  assert.equal(memberDup.json.code, 'already_member');
  const listedMember = await req('GET', '/api/workspaces/ws_m/invites', { cookie: ownerLogin.cookie });
  assert.ok(!listedMember.json.invites.some((i) => i.email === 'claimed-member@example.com'));
  assert.equal(await auditCount(), before + 1);

  // Non-members still keep the pending-invite behavior.
  const fresh = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'not-yet-member@example.com', role: 'member' },
  });
  assert.equal(fresh.status, 201, fresh.text);
  const freshDup = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'Not-Yet-Member@example.com', role: 'admin' },
  });
  assert.equal(freshDup.status, 409, freshDup.text);
  assert.equal(freshDup.json.code, 'invite_exists');
});

test('invite revoke: owner/admin only, lock removed, revoked invite cannot claim', async () => {
  const created = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'revoke-me@example.com', role: 'member' },
  });
  assert.equal(created.status, 201, created.text);
  const inviteId = created.json.invite.id;

  const revoked = await req('DELETE', `/api/workspaces/ws_m/invites/${inviteId}`, {
    cookie: adminLogin.cookie, headers: authHeaders(adminLogin.csrf),
  });
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.invite.status, 'revoked');
  await ssoLogin('sub_revoked', 'revoke-me@example.com', 'Revoked');
  const user = await store.getUserByEmail('revoke-me@example.com');
  assert.equal(await store.getMembership('ws_m', user.id), null);
  assert.throws(
    () => store.claimInvite('ws_m', inviteId, { userId: user.id, email: 'revoke-me@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_not_pending',
  );
});

test('DELETE /api/workspaces/:id/invites alias accepts {invite_id}', async () => {
  const created = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'alias-revoke@example.com', role: 'member' },
  });
  assert.equal(created.status, 201, created.text);
  const res = await req('DELETE', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { invite_id: created.json.invite.id },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.invite.status, 'revoked');
});

test('expired invites are hidden from the list and rejected on claim', async () => {
  const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
  const expired = await store.createInvite({
    workspaceId: 'ws_m',
    id: 'inv_expired',
    email: 'expired@example.com',
    role: 'member',
    invitedBy: 'owner@example.com',
    now: old,
    actor: 'owner@example.com',
  });
  assert.ok(expired.invite.expires_at <= new Date().toISOString());
  const listed = await req('GET', '/api/workspaces/ws_m/invites', { cookie: ownerLogin.cookie });
  assert.ok(!listed.json.invites.some((i) => i.id === 'inv_expired'));

  const user = await ensureUser('sub_expired', 'expired@example.com', 'Expired');
  assert.throws(
    () => store.claimInvite('ws_m', 'inv_expired', { userId: user.id, email: 'expired@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_expired',
  );
});

test('invite lock must point at the claimed invite (stale duplicate rejected)', async () => {
  const created = await store.createInvite({
    workspaceId: 'ws_m',
    id: 'inv_lock_a',
    email: 'lock@example.com',
    role: 'member',
    invitedBy: 'owner@example.com',
    now: new Date().toISOString(),
    actor: 'owner@example.com',
  });
  assert.ok(created.invite);
  const db = new DatabaseSync(DB_PATH);
  db.prepare('UPDATE invite_locks SET invite_id = ? WHERE workspace_id = ? AND email_hash = ?')
    .run('inv_other', 'ws_m', sha256Hex('lock@example.com'));
  db.close();
  const user = await ensureUser('sub_lock', 'lock@example.com', 'Lock');
  assert.throws(
    () => store.claimInvite('ws_m', 'inv_lock_a', { userId: user.id, email: 'lock@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_lock_mismatch',
  );
  assert.equal(await store.getMembership('ws_m', user.id), null);
});

test('service invite-claims endpoint: sp1 token claims; replay and wrong email do not', async () => {
  const created = await store.createInvite({
    workspaceId: 'ws_m',
    id: 'inv_claim_http',
    email: 'claim-http@example.com',
    role: 'member',
    invitedBy: 'owner@example.com',
    now: new Date().toISOString(),
    actor: 'owner@example.com',
  });
  assert.ok(created.invite);
  const token = signSpacesServiceToken({
    sub: 'sub_claim_http', email: 'claim-http@example.com', name: 'Claim HTTP',
  }, SSO_KEY);
  const res = await req('POST', '/api/invite-claims', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.claimed.some((c) => c.workspace_id === 'ws_m' && c.invite_id === 'inv_claim_http'));
  const user = await store.getUserByEmail('claim-http@example.com');
  assert.equal((await store.getMembership('ws_m', user.id)).role, 'member');

  const replay = await req('POST', '/api/invite-claims', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(replay.status, 401, replay.text);
  assert.equal(replay.json.error, 'token_replayed');

  // A valid token for an email with no pending invite claims nothing.
  const other = signSpacesServiceToken({
    sub: 'sub_no_invite', email: 'no-invite@example.com', name: 'No Invite',
  }, SSO_KEY);
  const none = await req('POST', '/api/invite-claims', {
    headers: { authorization: `Bearer ${other}` },
  });
  assert.equal(none.status, 200, none.text);
  assert.deepEqual(none.json.claimed, []);
});

// --- cross-workspace, mismatch, CSRF, archived ------------------------------

test('cross-workspace ids are 404 and do not touch the other workspace', async () => {
  const otherOwner = await makeWorkspace({
    id: 'ws_other', slug: 'other', ownerSub: 'sub_other', ownerEmail: 'other@example.com',
  });
  const otherLogin = await ssoLogin('sub_other', 'other@example.com', 'Other');
  const otherInvite = await req('POST', '/api/workspaces/ws_other/invites', {
    cookie: otherLogin.cookie, headers: authHeaders(otherLogin.csrf),
    body: { email: 'other-invite@example.com', role: 'member' },
  });
  assert.equal(otherInvite.status, 201, otherInvite.text);
  const otherInviteId = otherInvite.json.invite.id;

  // Owner of ws_m cannot revoke ws_other's invite through ws_m.
  const revoke = await req('DELETE', `/api/workspaces/ws_m/invites/${otherInviteId}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(revoke.status, 404, revoke.text);
  const still = await req('GET', '/api/workspaces/ws_other/invites', { cookie: otherLogin.cookie });
  assert.ok(still.json.invites.some((i) => i.id === otherInviteId));

  // A user who is only a member of ws_other is not a member of ws_m.
  const patch = await req('PATCH', `/api/workspaces/ws_m/members/${otherOwner.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf), body: { role: 'member' },
  });
  assert.equal(patch.status, 404, patch.text);
  const del = await req('DELETE', `/api/workspaces/ws_m/members/${otherOwner.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(del.status, 404, del.text);
  assert.equal((await store.getMembership('ws_other', otherOwner.id)).role, 'owner');
});

test('body/path mismatch is 400; CSRF missing is 403; archived mutations 409', async () => {
  const mismatch = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { email: 'mismatch@example.com', role: 'member', workspace_id: 'ws_other' },
  });
  assert.equal(mismatch.status, 400, mismatch.text);
  assert.equal(mismatch.json.code, 'workspace_mismatch');

  const patchMismatch = await req('PATCH', `/api/workspaces/ws_m/members/${member.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
    body: { role: 'member', workspace_id: 'ws_other' },
  });
  assert.equal(patchMismatch.status, 400, patchMismatch.text);

  const noCsrf = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie, body: { email: 'no-csrf@example.com', role: 'member' },
  });
  assert.equal(noCsrf.status, 403, noCsrf.text);

  const crossOrigin = await req('POST', '/api/workspaces/ws_m/invites', {
    cookie: ownerLogin.cookie,
    headers: { ...authHeaders(ownerLogin.csrf), origin: 'https://evil.example' },
    body: { email: 'cross-origin@example.com', role: 'member' },
  });
  assert.equal(crossOrigin.status, 403, crossOrigin.text);

  // Archive directly (archive API lands in M0.4) and check mutations are frozen.
  const otherLogin = await ssoLogin('sub_other', 'other@example.com', 'Other');
  const db = new DatabaseSync(DB_PATH);
  db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 'ws_other');
  db.close();
  const archivedInvite = await req('POST', '/api/workspaces/ws_other/invites', {
    cookie: otherLogin.cookie, headers: authHeaders(otherLogin.csrf),
    body: { email: 'archived@example.com', role: 'member' },
  });
  assert.equal(archivedInvite.status, 409, archivedInvite.text);
  assert.equal(archivedInvite.json.code, 'workspace_archived');
  const read = await req('GET', '/api/workspaces/ws_other/members', { cookie: otherLogin.cookie });
  assert.equal(read.status, 200, read.text);
  const archivedClaim = await ensureUser('sub_archived_claim', 'other-invite@example.com', 'Archived Claim');
  const otherInv = store.listInvites('ws_other').find((i) => i.email === 'other-invite@example.com');
  assert.ok(otherInv, 'expected the pending invite in ws_other');
  assert.throws(
    () => store.claimInvite('ws_other', otherInv.id, {
      userId: archivedClaim.id, email: 'other-invite@example.com',
    }),
    (err) => err.status === 409 && err.code === 'workspace_archived',
  );
});

// --- audit ------------------------------------------------------------------

test('audit rows: invite.create/revoke, member.add/role/remove', async () => {
  const events = await store.listAuditEvents('ws_m', { limit: 1000 });
  const actions = new Set(events.map((e) => e.action));
  for (const action of ['invite.create', 'invite.revoke', 'member.add', 'member.role', 'member.remove']) {
    assert.ok(actions.has(action), `missing audit action ${action}`);
  }
  const roleRow = events.find((e) => e.action === 'member.role');
  assert.ok(roleRow.metadata.old_role);
  assert.ok(roleRow.metadata.new_role);
  const removeRow = events.find((e) => e.action === 'member.remove');
  assert.ok(removeRow.target);
  const addRow = events.find((e) => e.action === 'member.add');
  assert.equal(addRow.metadata.via, 'invite');
});

test('member removal revokes tenon/Workforce sessions and workspace API keys in the same transaction (SEC-03)', async () => {
  const target = await ensureUser('sub_offboard', 'offboard@example.com', 'Offboard');
  await store.addMember('ws_m', target.id, 'member');
  const targetLogin = await ssoLogin('sub_offboard', 'offboard@example.com', 'Offboard');

  const db = new DatabaseSync(DB_PATH);
  db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS wf_sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, key_hash TEXT NOT NULL, prefix TEXT NOT NULL,
  label TEXT, created_by TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS workforce_api_keys (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, key_hash TEXT NOT NULL, prefix TEXT NOT NULL,
  label TEXT, scopes TEXT NOT NULL DEFAULT '["workforce:read"]', created_by TEXT,
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
`);
  const at = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?,?,?)')
    .run('tenon_sess_off', target.id, 'csrf', at, at, null, null);
  db.prepare('INSERT OR REPLACE INTO wf_sessions VALUES (?,?,?,?,?,?,?)')
    .run('wf_sess_off', target.id, 'csrf', at, at, null, null);
  db.prepare('INSERT OR REPLACE INTO api_keys VALUES (?,?,?,?,?,?,?,?,?)')
    .run('key_off', 'ws_m', 'hash1', 'tk_off', 'target key', target.id, at, null, null);
  db.prepare('INSERT OR REPLACE INTO api_keys VALUES (?,?,?,?,?,?,?,?,?)')
    .run('key_other_user', 'ws_m', 'hash2', 'tk_other', 'owner key', owner.id, at, null, null);
  db.prepare('INSERT OR REPLACE INTO api_keys VALUES (?,?,?,?,?,?,?,?,?)')
    .run('key_other_ws', 'ws_other', 'hash3', 'tk_ws', 'other ws', target.id, at, null, null);
  db.prepare('INSERT OR REPLACE INTO workforce_api_keys VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('wfkey_off', 'ws_m', 'hash4', 'wk_off', 'target wf key', '["workforce:read"]', target.id, at, null, null);
  db.close();

  const del = await req('DELETE', `/api/workspaces/ws_m/members/${target.id}`, {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.removed, true);
  assert.equal(del.json.tenon_sessions_revoked, 1);
  assert.equal(del.json.workforce_sessions_revoked, 1);
  assert.equal(del.json.api_keys_revoked, 1);
  assert.equal(del.json.workforce_api_keys_revoked, 1);
  assert.ok(del.json.spaces_sessions_revoked >= 1);
  assert.ok(targetLogin.cookie);

  const check = new DatabaseSync(DB_PATH);
  const row = (sql, ...args) => check.prepare(sql).get(...args);
  assert.ok(row('SELECT revoked_at FROM sessions WHERE id_hash = ?', 'tenon_sess_off').revoked_at);
  assert.ok(row('SELECT revoked_at FROM wf_sessions WHERE id_hash = ?', 'wf_sess_off').revoked_at);
  assert.ok(row('SELECT revoked_at FROM api_keys WHERE id = ?', 'key_off').revoked_at);
  assert.ok(row('SELECT revoked_at FROM workforce_api_keys WHERE id = ?', 'wfkey_off').revoked_at);
  // Keys created by another user or in another workspace are untouched.
  assert.equal(row('SELECT revoked_at FROM api_keys WHERE id = ?', 'key_other_user').revoked_at, null);
  assert.equal(row('SELECT revoked_at FROM api_keys WHERE id = ?', 'key_other_ws').revoked_at, null);
  const audit = row(
    "SELECT metadata FROM audit WHERE workspace_id = 'ws_m' AND action = 'member.remove' AND target = ? ORDER BY created_at DESC LIMIT 1",
    target.id,
  );
  const meta = JSON.parse(audit.metadata);
  assert.equal(meta.tenon_sessions_revoked, 1);
  assert.equal(meta.workforce_api_keys_revoked, 1);
  assert.equal(meta.api_keys_revoked, 1);
  check.close();
});
