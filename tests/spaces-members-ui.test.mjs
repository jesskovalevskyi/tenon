// Spaces M0.3 UI — members and invites page.
// Part 1 asserts the pure HTML contract in spaces/ui.mjs; part 2 exercises the
// server-rendered /w/:slug/members routes against a local SQLite store (no live data).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import {
  SPACES_CSS,
  SPACES_UI_SCRIPT_BODY,
  renderMembersPage,
} from '../spaces/ui.mjs';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';

// --- Part 1: pure renderer --------------------------------------------------

const ctx = {
  user: { email: 'owner@example.com', name: 'Owner' },
  csrf: 'csrf-test-token',
};

const workspace = { id: 'ws_m', name: 'Members', slug: 'members', role: 'owner' };

const members = [
  { user_id: 'usr_owner', email: 'owner@example.com', name: 'Owner', role: 'owner', raw_role: 'owner', legacy_role: false },
  { user_id: 'usr_admin', email: 'admin@example.com', name: 'Admin', role: 'admin', raw_role: 'admin', legacy_role: false },
  { user_id: 'usr_member', email: 'member@example.com', name: 'Member', role: 'member', raw_role: 'member', legacy_role: false },
];

const pendingInvite = {
  id: 'inv_1',
  email: 'invitee@example.com',
  role: 'admin',
  invited_by: 'owner@example.com',
  created_at: '2026-12-28T00:00:00.000Z',
  expires_at: '2027-01-11T00:15:00.000Z',
  status: 'pending',
};

const inviteLink = 'https://spaces.tenon.page/login?redirect_to=%2Fw%2Fmembers%2Fmembers';

function assertSafeShell(html) {
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<img src="\/logo\.svg"/);
  assert.match(html, /<link rel="icon" href="\/favicon\.svg"/);
  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|use\.typekit/i);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.match(html, /:focus-visible/);
  assert.doesNotMatch(html, /\sstyle="/);
}

test('members page: owner sees members, invite form, role/remove controls, pending invites and copy link', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [pendingInvite],
    inviteLink,
  });
  assertSafeShell(html);
  assert.match(html, /<title>Members — Tenon Spaces<\/title>/);
  assert.match(html, /<h1>Members<\/h1>/);
  assert.match(html, /href="\/w\/members\/settings">← Workspace settings<\/a>/);
  assert.match(html, /href="\/w\/members\/members" aria-current="page">Members<\/a>/);
  assert.match(html, /<h2 id="members-heading">Members \(3\)<\/h2>/);
  assert.match(html, /<ul class="member-list" aria-labelledby="members-heading">/);
  assert.match(html, /<span class="member-email">owner@example\.com<\/span>/);
  assert.match(html, /class="badge role-owner">owner<\/span>/);
  assert.match(html, /class="badge role-admin">admin<\/span>/);
  assert.match(html, /class="badge role-member">member<\/span>/);

  // Invite form: labels, role options, POST to the HTML route and JSON API.
  assert.match(html, /<h2 id="invite-heading">Invite a member<\/h2>/);
  assert.match(html, /<form method="post" action="\/w\/members\/members\/invites" class="form invite-form" id="invite-form" data-api="\/api\/workspaces\/ws_m\/invites" data-api-method="POST" data-success-url="\/w\/members\/members" data-success-flash="invite_created"/);
  assert.match(html, /<label for="invite-email">Email<\/label>/);
  assert.match(html, /<input id="invite-email" name="email" type="email"/);
  assert.match(html, /<label for="invite-role">Role<\/label>/);
  assert.match(html, /<select id="invite-role" name="role"/);
  assert.match(html, /<option value="member" selected>Member<\/option>/);
  assert.match(html, /<option value="admin">Admin<\/option>/);
  assert.match(html, /<option value="owner">Owner<\/option>/);
  assert.match(html, /<button type="submit" class="btn primary">Create invite<\/button>/);

  // Copy invite link control plus a visible, selectable no-JS fallback.
  assert.match(html, /<input id="invite-link" class="invite-link" type="text" readonly value="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">/);
  assert.match(html, /<button class="btn" type="button" data-copy-link="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">Copy invite link<\/button>/);
  assert.match(html, /aria-live="polite" data-copy-status/);

  // Role selects and remove controls wire to the right HTML + API endpoints.
  assert.match(html, /<form method="post" action="\/w\/members\/members\/usr_admin\/role" class="member-role-form" data-api="\/api\/workspaces\/ws_m\/members\/usr_admin" data-api-method="PATCH"/);
  assert.match(html, /<form method="post" action="\/w\/members\/members\/usr_admin\/remove" class="member-remove-form" data-api="\/api\/workspaces\/ws_m\/members\/usr_admin" data-api-method="DELETE"/);
  assert.match(html, /<select id="member-role-1" name="role" data-role-select>/);
  assert.match(html, /<button type="submit" class="btn danger" data-remove-member aria-label="Remove admin@example\.com">Remove<\/button>/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);

  // Pending invites show the email, role, expiry and revoke control.
  assert.match(html, /<h2 id="pending-invites-heading">Pending invites \(1\)<\/h2>/);
  assert.match(html, /<span class="invite-email">invitee@example\.com<\/span>/);
  assert.match(html, /<span class="invite-expiry">Expires <time datetime="2027-01-11T00:15:00\.000Z">2027-01-11 00:15 UTC<\/time><\/span>/);
  assert.match(html, /<form method="post" action="\/w\/members\/members\/invites\/inv_1\/revoke" class="member-revoke-form" data-api="\/api\/workspaces\/ws_m\/invites\/inv_1" data-api-method="DELETE"/);
  assert.match(html, /<button type="submit" class="btn danger" data-revoke-invite aria-label="Revoke invite for invitee@example\.com">Revoke invite<\/button>/);
});

test('members page: admin gets invite/role/remove controls but cannot grant owner or touch owners', () => {
  const html = renderMembersPage({
    ctx,
    workspace: { ...workspace, role: 'admin' },
    viewerRole: 'admin',
    members,
    invites: [],
    inviteLink,
  });
  assertSafeShell(html);
  assert.match(html, /id="invite-form"/);
  assert.doesNotMatch(html, /<option value="owner"/);
  assert.match(html, /<option value="member" selected>Member<\/option>/);
  assert.match(html, /<option value="admin">Admin<\/option>/);
  // Owner row has no controls; the two non-owner rows do.
  assert.doesNotMatch(html, /aria-label="Remove owner@example\.com"/);
  assert.match(html, /aria-label="Remove admin@example\.com"/);
  assert.match(html, /aria-label="Remove member@example\.com"/);
  assert.equal((html.match(/data-role-select/g) || []).length, 2);
  assert.equal((html.match(/data-remove-member/g) || []).length, 2);
  assert.match(html, /No pending invites\./);
});

test('members page: member sees a read-only list with no invite, role, remove, revoke or copy controls', () => {
  const html = renderMembersPage({
    ctx: { ...ctx, user: { email: 'member@example.com' } },
    workspace: { ...workspace, role: 'member' },
    viewerRole: 'member',
    members,
    invites: [pendingInvite],
    inviteLink,
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Members<\/h1>/);
  assert.match(html, /<span class="member-email">owner@example\.com<\/span>/);
  assert.match(html, /class="badge role-owner">owner<\/span>/);
  assert.match(html, /Only workspace owners and admins can invite people or change roles\./);
  assert.doesNotMatch(html, /id="invite-form"/);
  assert.doesNotMatch(html, /Create invite/);
  assert.doesNotMatch(html, /data-role-select/);
  assert.doesNotMatch(html, /data-remove-member/);
  assert.doesNotMatch(html, /data-revoke-invite/);
  assert.doesNotMatch(html, /data-copy-link="/);
  assert.doesNotMatch(html, /Pending invites/);
  assert.doesNotMatch(html, /invitee@example\.com/);
});

test('members page: legacy roles are shown truthfully and unknown roles grant no access', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members: [
      { user_id: 'u_legacy', email: 'mgr@example.com', role: 'member', raw_role: 'manager', legacy_role: true },
      { user_id: 'u_unknown', email: 'weird@example.com', role: null, raw_role: 'superuser', legacy_role: true },
    ],
    invites: [],
    inviteLink,
  });
  assert.match(html, /class="badge role-member">member<\/span>/);
  assert.match(html, /class="badge badge-legacy">stored as manager<\/span>/);
  assert.match(html, /Stored role “manager” is treated as member\./);
  assert.match(html, /class="badge role-unknown">no access<\/span>/);
  assert.match(html, /class="badge badge-legacy">stored as superuser<\/span>/);
  assert.match(html, /Stored role “superuser” is not a valid Spaces role; no access is granted\./);
  assert.match(html, /<option value="" selected disabled>Select role<\/option>/);
});

test('members page: escapes member and invite fields', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members: [
      { user_id: 'u_x', email: '<script>alert(1)</script>@example.com', role: 'member', raw_role: '<b>manager</b>', legacy_role: true },
    ],
    invites: [
      { id: 'inv_x', email: '"><img src=x onerror=alert(1)>', role: 'member', expires_at: '2027-01-11T00:15:00.000Z' },
    ],
    inviteLink,
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;@example\.com/);
  assert.doesNotMatch(html, /<b>manager<\/b>/);
  assert.match(html, /stored as &lt;b&gt;manager&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<img src=x onerror=/);
});

test('members page: error states show a banner and preserve invite values', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [],
    inviteLink,
    values: { email: 'not-an-email', role: 'admin' },
    error: 'A valid email is required',
    errorCode: 'invalid_email',
    status: 400,
  });
  assert.match(html, /<div class="banner err" role="alert">A valid email is required<\/div>/);
  assert.match(html, /id="invite-email"[^>]*value="not-an-email"/);
  assert.match(html, /id="invite-email"[^>]*aria-invalid="true"/);
  assert.match(html, /data-error-for="email" role="alert">A valid email is required<\/p>/);
  assert.match(html, /<option value="admin" selected>Admin<\/option>/);

  const lastOwner = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [],
    inviteLink,
    error: 'A workspace must keep at least one owner',
    errorCode: 'last_owner',
    status: 409,
  });
  assert.match(lastOwner, /<div class="banner err" role="alert">A workspace must keep at least one owner<\/div>/);
});

test('members page: invite email disabled keeps no-email note and copy-link flash', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [],
    inviteLink,
    flash: 'invite_created',
  });
  assert.match(html, /<p class="form-note">No email is sent\. Copy this link and send it to the invited person\.<\/p>/);
  assert.match(html, /<div class="banner ok" role="status">Invite created\. Copy the link and send it to the invited person\.<\/div>/);
  assert.match(html, /data-copy-link="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">Copy invite link<\/button>/);
  assert.match(html, /<input id="invite-link" class="invite-link" type="text" readonly value="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">/);
});

test('members page: invite email enabled says invitee is emailed and keeps copy-link', () => {
  const html = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [],
    inviteLink,
    flash: 'invite_created',
    inviteEmailEnabled: true,
  });
  assert.match(html, /<p class="form-note">We will email the invitee a sign-in link\. You can still copy this link and send it yourself\.<\/p>/);
  assert.doesNotMatch(html, /No email is sent/);
  assert.match(html, /<div class="banner ok" role="status">Invite created\. We emailed the sign-in link to the invitee; you can also copy it below\.<\/div>/);
  assert.match(html, /data-copy-link="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">Copy invite link<\/button>/);
  assert.match(html, /<input id="invite-link" class="invite-link" type="text" readonly value="https:\/\/spaces\.tenon\.page\/login\?redirect_to=%2Fw%2Fmembers%2Fmembers">/);
  // Other flashes are unaffected by the invite_created override.
  const other = renderMembersPage({
    ctx,
    workspace,
    viewerRole: 'owner',
    members,
    invites: [],
    inviteLink,
    flash: 'invite_revoked',
    inviteEmailEnabled: true,
  });
  assert.match(other, /<div class="banner ok" role="status">Invite revoked\.<\/div>/);
});

test('members page: 320px responsive rule and accessible tap targets exist', () => {
  assert.match(SPACES_CSS, /@media \(max-width: 360px\)/);
  assert.match(SPACES_CSS, /\.member-row, \.invite-row \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(SPACES_CSS, /\.invite-link-row \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(SPACES_CSS, /select:focus-visible/);
  assert.match(SPACES_CSS, /min-height: 44px/);
  const html = renderMembersPage({ ctx, workspace, viewerRole: 'owner', members, invites: [pendingInvite], inviteLink });
  assert.match(html, /@media \(max-width: 360px\)/);
});

test('inline script: parses, supports copy-link and members success redirects', () => {
  assert.doesNotThrow(() => new vm.Script(SPACES_UI_SCRIPT_BODY));
  assert.match(SPACES_UI_SCRIPT_BODY, /data-copy-link/);
  assert.match(SPACES_UI_SCRIPT_BODY, /data-copy-status/);
  assert.match(SPACES_UI_SCRIPT_BODY, /data-success-url/);
  assert.match(SPACES_UI_SCRIPT_BODY, /invite_exists/);
});

// --- Part 2: server-rendered routes ----------------------------------------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-members-ui-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-members-ui-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-members-ui-session-secret-0123456789abcdef0123456789';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://spaces.test';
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

async function req(method, pathname, { cookie = null, headers = {}, body = undefined, form = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined && typeof body !== 'string') {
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

const owner = await store.upsertUser({ googleSub: 'sub_ui_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_ui_admin', email: 'admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_ui_member', email: 'member@example.com', name: 'Member' });
const legacy = await store.upsertUser({ googleSub: 'sub_ui_legacy', email: 'legacy@example.com', name: 'Legacy' });
await store.createWorkspace({
  id: 'ws_ui',
  name: 'UI Members',
  slug: 'ui-members',
  actor: 'owner@example.com',
  ownerUserId: owner.id,
  auditId: 'aud_ui_create',
});
await store.addMember('ws_ui', admin.id, 'admin');
await store.addMember('ws_ui', member.id, 'member');
{
  const db = new DatabaseSync(DB_PATH);
  db.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run('ws_ui', legacy.id, 'manager', new Date().toISOString());
  db.close();
}

const ownerLogin = await ssoLogin('sub_ui_owner', 'owner@example.com', 'Owner');
const adminLogin = await ssoLogin('sub_ui_admin', 'admin@example.com', 'Admin');
const memberLogin = await ssoLogin('sub_ui_member', 'member@example.com', 'Member');

test('route: anonymous members page redirects to login', async () => {
  const res = await req('GET', '/w/ui-members/members');
  assert.equal(res.status, 303);
  assert.equal(res.location, '/login?redirect_to=%2Fw%2Fui-members%2Fmembers');
});

test('route: owner page renders controls, invite link and legacy role', async () => {
  const res = await req('GET', '/w/ui-members/members', { cookie: ownerLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.text, /<h1>Members<\/h1>/);
  assert.match(res.text, /id="invite-form"/);
  assert.match(res.text, /data-api="\/api\/workspaces\/ws_ui\/invites"/);
  assert.match(res.text, /<option value="owner">Owner<\/option>/);
  assert.match(res.text, /data-role-select/);
  assert.match(res.text, /data-remove-member/);
  assert.match(res.text, /data-copy-link="http:\/\/spaces\.test\/login\?redirect_to=%2Fw%2Fui-members%2Fmembers"/);
  assert.match(res.text, /name="_csrf" value="/);
  assert.match(res.text, /legacy@example\.com/);
  assert.match(res.text, /stored as manager/);
  assert.match(res.text, /treated as member/);
});

test('route: admin sees invite form but no owner option or owner-row controls', async () => {
  const res = await req('GET', '/w/ui-members/members', { cookie: adminLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /id="invite-form"/);
  assert.doesNotMatch(res.text, /<option value="owner"/);
  assert.doesNotMatch(res.text, /aria-label="Remove owner@example\.com"/);
  assert.match(res.text, /aria-label="Remove member@example\.com"/);
});

test('route: member sees a read-only list with no owner/admin controls', async () => {
  const res = await req('GET', '/w/ui-members/members', { cookie: memberLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>Members<\/h1>/);
  assert.match(res.text, /owner@example\.com/);
  assert.doesNotMatch(res.text, /id="invite-form"/);
  assert.doesNotMatch(res.text, /data-role-select/);
  assert.doesNotMatch(res.text, /data-remove-member/);
  assert.doesNotMatch(res.text, /data-copy-link="/);
  assert.doesNotMatch(res.text, /Pending invites/);
});

test('route: invite create/revoke round trip with CSRF and expiry shown', async () => {
  const noCsrf = await req('POST', '/w/ui-members/members/invites', {
    cookie: ownerLogin.cookie,
    form: { email: 'invitee@example.com', role: 'admin' },
  });
  assert.equal(noCsrf.status, 403);

  const created = await req('POST', '/w/ui-members/members/invites', {
    cookie: ownerLogin.cookie,
    form: { email: 'invitee@example.com', role: 'admin', _csrf: ownerLogin.csrf },
  });
  assert.equal(created.status, 303, created.text);
  assert.equal(created.location, '/w/ui-members/members?flash=invite_created');

  const page = await req('GET', '/w/ui-members/members?flash=invite_created', { cookie: ownerLogin.cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Invite created\. Copy the link and send it to the invited person\./);
  assert.match(page.text, /invitee@example\.com/);
  assert.match(page.text, /<time datetime="[^"]+">\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/time>/);
  const inviteMatch = page.text.match(/action="\/w\/ui-members\/members\/invites\/([^/]+)\/revoke"/);
  assert.ok(inviteMatch, 'revoke form should include the invite id');
  assert.match(page.text, /data-api="\/api\/workspaces\/ws_ui\/invites\/[^"]+" data-api-method="DELETE"/);

  const duplicate = await req('POST', '/w/ui-members/members/invites', {
    cookie: ownerLogin.cookie,
    form: { email: 'invitee@example.com', role: 'admin', _csrf: ownerLogin.csrf },
  });
  assert.equal(duplicate.status, 409, duplicate.text);
  assert.match(duplicate.text, /Pending invite already exists for email/);

  const revoked = await req('POST', `/w/ui-members/members/invites/${inviteMatch[1]}/revoke`, {
    cookie: ownerLogin.cookie,
    form: { _csrf: ownerLogin.csrf },
  });
  assert.equal(revoked.status, 303, revoked.text);
  assert.equal(revoked.location, '/w/ui-members/members?flash=invite_revoked');
  const afterRevoke = await req('GET', '/w/ui-members/members', { cookie: ownerLogin.cookie });
  assert.doesNotMatch(afterRevoke.text, /invitee@example\.com/);
});

test('route: admin cannot invite an owner; member cannot mutate anything', async () => {
  const adminOwner = await req('POST', '/w/ui-members/members/invites', {
    cookie: adminLogin.cookie,
    form: { email: 'owner2@example.com', role: 'owner', _csrf: adminLogin.csrf },
  });
  assert.equal(adminOwner.status, 403, adminOwner.text);
  assert.match(adminOwner.text, /Only workspace owners can grant the owner role/);
  assert.equal((await store.listInvites('ws_ui')).length, 0);

  const memberInvite = await req('POST', '/w/ui-members/members/invites', {
    cookie: memberLogin.cookie,
    form: { email: 'nope@example.com', role: 'member', _csrf: memberLogin.csrf },
  });
  assert.equal(memberInvite.status, 403, memberInvite.text);
  assert.match(memberInvite.text, /Only workspace owners or admins can manage members and invites/);

  const memberRole = await req('POST', `/w/ui-members/members/${member.id}/role`, {
    cookie: memberLogin.cookie,
    form: { role: 'admin', _csrf: memberLogin.csrf },
  });
  assert.equal(memberRole.status, 403, memberRole.text);
  assert.equal((await store.getMembership('ws_ui', member.id)).role, 'member');
});

test('route: role change wires to the store and the last owner is protected', async () => {
  const badCsrf = await req('POST', `/w/ui-members/members/${member.id}/role`, {
    cookie: ownerLogin.cookie,
    form: { role: 'admin', _csrf: 'wrong-token' },
  });
  assert.equal(badCsrf.status, 403);

  const promoted = await req('POST', `/w/ui-members/members/${member.id}/role`, {
    cookie: ownerLogin.cookie,
    form: { role: 'admin', _csrf: ownerLogin.csrf },
  });
  assert.equal(promoted.status, 303, promoted.text);
  assert.equal(promoted.location, '/w/ui-members/members?flash=role_updated');
  assert.equal((await store.getMembership('ws_ui', member.id)).role, 'admin');

  const lastOwner = await req('POST', `/w/ui-members/members/${owner.id}/role`, {
    cookie: ownerLogin.cookie,
    form: { role: 'member', _csrf: ownerLogin.csrf },
  });
  assert.equal(lastOwner.status, 409, lastOwner.text);
  assert.match(lastOwner.text, /A workspace must keep at least one owner/);
  assert.equal((await store.getMembership('ws_ui', owner.id)).role, 'owner');

  const lastOwnerRemove = await req('POST', `/w/ui-members/members/${owner.id}/remove`, {
    cookie: ownerLogin.cookie,
    form: { _csrf: ownerLogin.csrf },
  });
  assert.equal(lastOwnerRemove.status, 409, lastOwnerRemove.text);
  assert.equal((await store.getMembership('ws_ui', owner.id)).role, 'owner');
});

test('route: remove member wires to the store', async () => {
  const removed = await req('POST', `/w/ui-members/members/${legacy.id}/remove`, {
    cookie: ownerLogin.cookie,
    form: { _csrf: ownerLogin.csrf },
  });
  assert.equal(removed.status, 303, removed.text);
  assert.equal(removed.location, '/w/ui-members/members?flash=member_removed');
  assert.equal(await store.getMembership('ws_ui', legacy.id), null);
  const page = await req('GET', '/w/ui-members/members', { cookie: ownerLogin.cookie });
  assert.doesNotMatch(page.text, /legacy@example\.com/);
});
