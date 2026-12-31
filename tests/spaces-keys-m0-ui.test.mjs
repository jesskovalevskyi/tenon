// Keys M0 UI: Spaces /w/:slug/keys page. Covers the owner/admin gate (403 page),
// the Keys nav tab, create with scope checkboxes (reads checked, writes
// unchecked, no spaces:* scopes), show-once plaintext, metadata list, revoke
// and rotate confirm pages, validation errors, CSRF and the archived read-only
// state.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { WORKSPACE_KEY_SCOPE_GROUPS, renderWorkspaceKeysPage, renderKeyConfirmPage } from '../spaces/ui.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-keys-m0-ui-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-keys-ui-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-keys-ui-session-secret-0123456789abcdef0123';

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

async function req(method, pathname, { cookie = null, headers = {}, form = null } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
      if (Array.isArray(value)) for (const item of value) params.append(key, item);
      else params.append(key, value);
    }
    body = params.toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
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
    form: { token },
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: JSON.parse(session.text).csrf_token };
}

const KEY_RE = /^tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}$/;

async function makeWorkspace({ id, slug, ownerSub, ownerEmail }) {
  const owner = await store.upsertUser({ googleSub: ownerSub, email: ownerEmail, name: 'Owner' });
  await store.createWorkspace({
    id, name: slug, slug, actor: ownerEmail, ownerUserId: owner.id, auditId: `aud_${id}`,
  });
  return owner;
}

const owner = await makeWorkspace({ id: 'ws_kui', slug: 'keys-ui', ownerSub: 'sub_kui_owner', ownerEmail: 'kui-owner@example.com' });
const member = await store.upsertUser({ googleSub: 'sub_kui_member', email: 'kui-member@example.com', name: 'Member' });
const stranger = await store.upsertUser({ googleSub: 'sub_kui_stranger', email: 'kui-stranger@example.com', name: 'Stranger' });
await store.addMember('ws_kui', member.id, 'member');
const ownerLogin = await ssoLogin('sub_kui_owner', 'kui-owner@example.com', 'Owner');
const memberLogin = await ssoLogin('sub_kui_member', 'kui-member@example.com', 'Member');
const strangerLogin = await ssoLogin('sub_kui_stranger', 'kui-stranger@example.com', 'Stranger');
const admin = await store.upsertUser({ googleSub: 'sub_kui_admin', email: 'kui-admin@example.com', name: 'Admin' });
await store.addMember('ws_kui', admin.id, 'admin');
const adminLogin = await ssoLogin('sub_kui_admin', 'kui-admin@example.com', 'Admin');

function formPost(login, pathname, fields) {
  return req('POST', pathname, {
    cookie: login.cookie,
    headers: { origin: base, 'sec-fetch-site': 'same-origin' },
    form: { _csrf: login.csrf, ...fields },
  });
}

// --- pure markup ------------------------------------------------------------

test('scope groups offer tasks, workforce, flows and reports; reads checked, writes unchecked by default', () => {
  const values = WORKSPACE_KEY_SCOPE_GROUPS.flatMap((g) => g.scopes.map((s) => s.value));
  assert.deepEqual(values, [
    'tasks:read', 'tasks:write',
    'workforce:read', 'workforce:sync',
    'flows:read', 'flows:write',
    'reports:read', 'reports:write',
  ]);
  assert.equal(values.some((v) => v.startsWith('spaces:')), false, 'spaces scopes not offered in M0');
  const html = renderWorkspaceKeysPage({
    ctx: { user: { email: 'o@example.com' }, csrf: 'c' },
    workspace: { slug: 'alpha', name: 'Alpha', role: 'owner' },
    keys: [],
  });
  assert.match(html, /<fieldset class="scope-group">\s*<legend>Tasks \(tenon\.page\)<\/legend>/);
  assert.match(html, /<legend>Crew \(crew\.tenon\.page\)<\/legend>/);
  assert.match(html, /<legend>Flows \(tenon\.page\)<\/legend>/);
  assert.match(html, /<legend>Reports \(tenon\.page\)<\/legend>/);
  assert.match(html, /id="key-scope-tasks-read" name="scopes" value="tasks:read" checked>/);
  assert.match(html, /id="key-scope-workforce-read" name="scopes" value="workforce:read" checked>/);
  assert.match(html, /id="key-scope-tasks-write" name="scopes" value="tasks:write">/);
  assert.match(html, /id="key-scope-workforce-sync" name="scopes" value="workforce:sync">/);
  assert.match(html, /id="key-scope-flows-read" name="scopes" value="flows:read">/);
  assert.match(html, /id="key-scope-flows-write" name="scopes" value="flows:write">/);
  assert.match(html, /id="key-scope-reports-read" name="scopes" value="reports:read">/);
  assert.match(html, /id="key-scope-reports-write" name="scopes" value="reports:write">/);
  assert.doesNotMatch(html, /name="scopes" value="spaces:/);
  assert.match(html, /<a href="\/w\/alpha\/keys" aria-current="page">Keys<\/a>/, 'Keys tab active');
});

test('confirm page names the key and explains revoke vs rotate', () => {
  const key = {
    id: 'key_1', prefix: 'tnn_abcd1234', label: 'Agent', scopes: ['tasks:read', 'workforce:read'], status: 'active',
  };
  const revoke = renderKeyConfirmPage({
    ctx: { csrf: 'c' }, workspace: { slug: 'alpha', name: 'Alpha', role: 'owner' }, key, action: 'revoke',
  });
  assert.match(revoke, /<h1>Revoke key<\/h1>/);
  assert.match(revoke, /Revoking stops this key on the next request in tenon and Crew\. This cannot be undone\./);
  assert.match(revoke, /action="\/w\/alpha\/keys\/key_1\/revoke"/);
  assert.match(revoke, /<button type="submit" class="btn danger">Revoke key<\/button>/);
  assert.match(revoke, /<a class="btn" href="\/w\/alpha\/keys">Cancel<\/a>/);
  const rotate = renderKeyConfirmPage({
    ctx: { csrf: 'c' }, workspace: { slug: 'alpha', name: 'Alpha', role: 'owner' }, key, action: 'rotate',
  });
  assert.match(rotate, /<h1>Rotate key<\/h1>/);
  assert.match(rotate, /Rotating revokes this key immediately and creates a replacement with the same label and scopes\./);
  assert.match(rotate, /action="\/w\/alpha\/keys\/key_1\/rotate"/);
  assert.match(rotate, /<button type="submit" class="btn primary">Rotate key<\/button>/);
});

// --- page routes ------------------------------------------------------------

test('keys page: owner sees the create form and empty list; nav has Keys; member gets 403; stranger 404', async () => {
  const page = await req('GET', '/w/keys-ui/keys', { cookie: ownerLogin.cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<title>Keys — Tenon Spaces<\/title>/);
  assert.match(page.text, /<a href="\/w\/keys-ui\/keys" aria-current="page">Keys<\/a>/);
  assert.match(page.text, /<h1>Keys<\/h1>/);
  assert.match(page.text, /id="create-key-form"/);
  assert.match(page.text, /action="\/w\/keys-ui\/keys"/);
  assert.match(page.text, /name="_csrf" value="[^"]+"/);
  assert.match(page.text, /id="keys-empty"/);
  assert.match(page.text, /No workspace keys yet/);
  assert.doesNotMatch(page.text, /name="scopes" value="spaces:/);

  const forbidden = await req('GET', '/w/keys-ui/keys', { cookie: memberLogin.cookie });
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.text, /Only workspace owners or admins can manage workspace keys\./);
  assert.doesNotMatch(forbidden.text, /id="create-key-form"/);

  const missing = await req('GET', '/w/keys-ui/keys', { cookie: strangerLogin.cookie });
  assert.equal(missing.status, 404);
});

test('create: POST form shows the plaintext once with copy-now warning; list is metadata only', async () => {
  const res = await formPost(adminLogin, '/w/keys-ui/keys', {
    label: 'Chief of staff',
    scopes: ['tasks:read', 'tasks:write', 'workforce:read'],
  });
  assert.equal(res.status, 201, res.text);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  const plain = res.text.match(/tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/);
  assert.ok(plain && KEY_RE.test(plain[0]), 'plaintext key rendered');
  assert.match(res.text, /id="new-api-key-banner" role="status"/);
  assert.match(res.text, /New API key \(shown once — copy it now\):/);
  assert.match(res.text, /Copy it now; it is stored hashed and will not be shown again\./);
  assert.match(res.text, /data-copy-link="tnn_/);
  assert.match(res.text, /<h2 id="keys-heading">Workspace keys \(1\)<\/h2>/);
  assert.match(res.text, /<td><code>tnn_[A-Za-z0-9]{8}<\/code><\/td>/);
  assert.match(res.text, /<td>Chief of staff<\/td>/);
  assert.match(res.text, /<li><span class="sr-only">Read tasks \(<\/span>tasks:read/);
  assert.match(res.text, /<td>kui-admin@example\.com<\/td>/);
  assert.match(res.text, /<span class="key-status-active">active<\/span>/);
  assert.match(res.text, /href="\/w\/keys-ui\/keys\/key_[^"]+\/rotate" aria-label="Rotate key Chief of staff"/);
  assert.match(res.text, /href="\/w\/keys-ui\/keys\/key_[^"]+\/revoke" aria-label="Revoke key Chief of staff"/);
  assert.equal(res.text.split(plain[0]).length - 1, 2, 'plaintext only in the show-once panel and its copy button');

  const rows = await store.listWorkspaceKeys('ws_kui');
  const row = rows.find((r) => r.label === 'Chief of staff');
  assert.ok(row);
  assert.equal(JSON.stringify(row).includes(plain[0]), false, 'plaintext never stored');

  // Reload: plaintext is gone, metadata stays.
  const reload = await req('GET', '/w/keys-ui/keys', { cookie: ownerLogin.cookie });
  assert.equal(reload.status, 200);
  assert.equal(reload.text.includes(plain[0]), false, 'plaintext never shown again');
  assert.match(reload.text, /<td>Chief of staff<\/td>/);
  assert.match(reload.text, /<span class="key-status-active">active<\/span>/);
  assert.doesNotMatch(reload.text, /id="new-api-key-banner"/);
});

test('create validation: label required/max 100, at least one scope, dependency rule, unsupported scope', async () => {
  const noLabel = await formPost(ownerLogin, '/w/keys-ui/keys', { label: '   ', scopes: ['tasks:read'] });
  assert.equal(noLabel.status, 400);
  assert.match(noLabel.text, /label is required \(1-100 chars\)/);
  assert.match(noLabel.text, /aria-invalid="true"/);

  const longLabel = await formPost(ownerLogin, '/w/keys-ui/keys', { label: 'x'.repeat(101), scopes: ['tasks:read'] });
  assert.equal(longLabel.status, 400);
  assert.match(longLabel.text, /label is too long \(max 100 chars\)/);

  const noScopes = await formPost(ownerLogin, '/w/keys-ui/keys', { label: 'No scopes' });
  assert.equal(noScopes.status, 400);
  assert.match(noScopes.text, /At least one scope is required/);
  assert.match(noScopes.text, /data-error-for="scopes" role="alert"/);

  const needsRead = await formPost(ownerLogin, '/w/keys-ui/keys', { label: 'Write only', scopes: ['tasks:write'] });
  assert.equal(needsRead.status, 400);
  assert.match(needsRead.text, /tasks:write requires tasks:read/);
  assert.match(needsRead.text, /value="Write only"/, 'label preserved on error');
  assert.match(needsRead.text, /value="tasks:write" checked>/, 'selection preserved on error');

  const unsupported = await formPost(ownerLogin, '/w/keys-ui/keys', { label: 'Odd', scopes: ['nope:read'] });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.text, /Unsupported scope: nope:read/);

  const csrf = await req('POST', '/w/keys-ui/keys', {
    cookie: ownerLogin.cookie,
    headers: { origin: base, 'sec-fetch-site': 'same-origin' },
    form: { label: 'No csrf', scopes: ['tasks:read'] },
  });
  assert.equal(csrf.status, 403);
  assert.match(csrf.text, /Invalid CSRF token/);
});

test('revoke: confirm page then POST; revoked key stays listed with no actions and never re-shows plaintext', async () => {
  const created = await formPost(ownerLogin, '/w/keys-ui/keys', { label: 'To revoke', scopes: ['tasks:read'] });
  assert.equal(created.status, 201);
  const id = created.text.match(/\/w\/keys-ui\/keys\/(key_[^/"]+)\/revoke/)[1];
  const plain = created.text.match(/tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/)[0];

  const confirm = await req('GET', `/w/keys-ui/keys/${id}/revoke`, { cookie: ownerLogin.cookie });
  assert.equal(confirm.status, 200);
  assert.match(confirm.text, /<h1>Revoke key<\/h1>/);
  assert.match(confirm.text, /To revoke/);
  assert.match(confirm.text, new RegExp(`action="/w/keys-ui/keys/${id}/revoke"`));
  assert.equal(confirm.text.includes(plain), false, 'confirm page never shows the plaintext');

  const done = await formPost(ownerLogin, `/w/keys-ui/keys/${id}/revoke`, {});
  assert.equal(done.status, 303);
  assert.equal(done.location, '/w/keys-ui/keys?flash=key_revoked');

  const list = await req('GET', '/w/keys-ui/keys?flash=key_revoked', { cookie: ownerLogin.cookie });
  assert.equal(list.status, 200);
  assert.match(list.text, /API key revoked\./);
  assert.match(list.text, /<span class="key-status-revoked">revoked /);
  assert.equal(list.text.includes(`/w/keys-ui/keys/${id}/revoke`), false, 'no revoke action on a revoked key');
  assert.equal(list.text.includes(`/w/keys-ui/keys/${id}/rotate`), false, 'no rotate action on a revoked key');
  assert.equal(list.text.includes(plain), false);

  const again = await req('GET', `/w/keys-ui/keys/${id}/revoke`, { cookie: ownerLogin.cookie });
  assert.equal(again.status, 303);
  assert.equal(again.location, '/w/keys-ui/keys');

  const unknown = await req('GET', '/w/keys-ui/keys/key_missing/revoke', { cookie: ownerLogin.cookie });
  assert.equal(unknown.status, 404);
});

test('rotate: confirm then POST shows a new plaintext once; old key is revoked', async () => {
  const created = await formPost(ownerLogin, '/w/keys-ui/keys', {
    label: 'To rotate', scopes: ['tasks:read', 'workforce:read'],
  });
  assert.equal(created.status, 201);
  const id = created.text.match(/\/w\/keys-ui\/keys\/(key_[^/"]+)\/rotate/)[1];
  const oldPlain = created.text.match(/tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/)[0];

  const confirm = await req('GET', `/w/keys-ui/keys/${id}/rotate`, { cookie: ownerLogin.cookie });
  assert.equal(confirm.status, 200);
  assert.match(confirm.text, /<h1>Rotate key<\/h1>/);
  assert.match(confirm.text, /To rotate/);
  assert.match(confirm.text, new RegExp(`action="/w/keys-ui/keys/${id}/rotate"`));

  const done = await formPost(ownerLogin, `/w/keys-ui/keys/${id}/rotate`, {});
  assert.equal(done.status, 201, done.text);
  assert.match(done.headers.get('cache-control') || '', /no-store/);
  const newPlain = done.text.match(/tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/);
  assert.ok(newPlain && newPlain[0] !== oldPlain, 'new plaintext shown once');
  assert.match(done.text, /id="new-api-key-banner" role="status"/);
  assert.match(done.text, /<td>To rotate<\/td>/g);
  assert.match(done.text, /<span class="key-status-revoked">revoked /);

  const rows = (await store.listWorkspaceKeys('ws_kui')).filter((r) => r.label === 'To rotate');
  assert.equal(rows.length, 2);
  const oldRow = rows.find((r) => r.id === id);
  const newRow = rows.find((r) => r.id !== id);
  assert.ok(oldRow.revoked_at, 'old key revoked');
  assert.equal(newRow.revoked_at, null, 'new key active');
  assert.equal(newRow.rotated_from, id);
  assert.deepEqual(newRow.scopes, ['tasks:read', 'workforce:read'], 'same scopes');
});

test('archived workspace: keys page is read-only and POST returns 409', async () => {
  await makeWorkspace({ id: 'ws_karch', slug: 'keys-arch', ownerSub: 'sub_karch', ownerEmail: 'karch@example.com' });
  const archLogin = await ssoLogin('sub_karch', 'karch@example.com', 'Owner');
  await store.archiveWorkspace('ws_karch', { actor: 'karch@example.com', auditId: 'aud_arch' });
  const page = await req('GET', '/w/keys-arch/keys', { cookie: archLogin.cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /This workspace is archived\./);
  assert.doesNotMatch(page.text, /id="create-key-form"/);

  const post = await formPost(archLogin, '/w/keys-arch/keys', { label: 'Nope', scopes: ['tasks:read'] });
  assert.equal(post.status, 409);
  assert.match(post.text, /This workspace is archived\. Restore it before making changes\./);
});
