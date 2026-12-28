import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';
import { encodeCursor } from '../lib/workforce-keyed-mcp.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-keyed-mcp-'));
const SERVICE_TOKEN_KEY = 'test-workforce-keyed-mcp-service-token-key-0123456789';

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

async function ssoLogin(role, { sub, email, workspaceId, workspaceSlug, workspaceName = 'Keyed Crew' }) {
  const token = signWorkforceServiceToken({
    sub,
    email,
    name: `${role} user`,
    workspace_id: workspaceId,
    workspace_slug: workspaceSlug,
    workspace_name: workspaceName,
    role,
  }, SERVICE_TOKEN_KEY);
  const res = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-wf_session');
  assert.ok(cookie, 'SSO must set a session cookie');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, session: session.json, workspace: session.json.workspace };
}

async function mcp(key, message, extraHeaders = {}) {
  return req('POST', '/mcp', {
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...extraHeaders,
    },
    body: message,
  });
}

await store.createWorkspace({ id: 'ws_keyed', name: 'Keyed Crew', slug: 'workforce', createdBy: 'test' });
await store.createWorkspace({ id: 'ws_other', name: 'Other Crew', slug: 'other', createdBy: 'test' });
const wfKeyed = store.forWorkspace('ws_keyed');
const wfOther = store.forWorkspace('ws_other');
await wfKeyed.seedDefaultOrg({ reset: true });
// Add two more sync changes so the change feed has something to page through.
await wfKeyed.updateOrg({ currency: 'USD' }, { actor: 'test' });
await wfKeyed.updateOrg({ currency: 'USD' }, { actor: 'test' });
// Reassign Linus twice to create historical (effective_to) reporting-edge rows.
// The snapshot must still return only the two active edges.
await wfKeyed.updateEmployee('emp_linus', { reports_to_employee_id: 'emp_ada' }, { actor: 'test' });
await wfKeyed.updateEmployee('emp_linus', { reports_to_employee_id: 'emp_grace' }, { actor: 'test' });
await wfOther.seedDefaultOrg({ reset: true });
await wfOther.updateOrg({ name: 'Other Crew Org' }, { actor: 'test' });

const owner = await ssoLogin('owner', {
  sub: 'sub_key_owner', email: 'keyowner@example.com', workspaceId: 'ws_keyed', workspaceSlug: 'workforce',
});
const admin = await ssoLogin('admin', {
  sub: 'sub_key_admin', email: 'keyadmin@example.com', workspaceId: 'ws_keyed', workspaceSlug: 'workforce',
});
const viewer = await ssoLogin('viewer', {
  sub: 'sub_key_viewer', email: 'keyviewer@example.com', workspaceId: 'ws_keyed', workspaceSlug: 'workforce',
});
const manager = await ssoLogin('manager', {
  sub: 'sub_key_manager', email: 'keymanager@example.com', workspaceId: 'ws_keyed', workspaceSlug: 'workforce',
});

test('key API: owner/admin create, hash-only storage, metadata list, CSRF and role gates', async () => {
  // No CSRF.
  const noCsrf = await req('POST', '/api/keys', { cookie: owner.cookie, body: { label: 'No CSRF' } });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  assert.equal(noCsrf.json.code, 'csrf');

  // viewer and manager are refused.
  for (const [who, label, expectedCode] of [
    [viewer, 'Viewer', 'read_only'],
    [manager, 'Manager', 'owner_admin_only'],
  ]) {
    const denied = await req('POST', '/api/keys', {
      cookie: who.cookie,
      headers: { 'x-csrf-token': who.csrf },
      body: { label: `${label} key` },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.code, expectedCode);
    const listDenied = await req('GET', '/api/keys', { cookie: who.cookie });
    assert.equal(listDenied.status, 403, listDenied.text);
  }

  // Unsupported scopes are rejected.
  for (const scope of ['workforce:write', 'workforce:admin', 'sharing:publish']) {
    const bad = await req('POST', '/api/keys', {
      cookie: owner.cookie,
      headers: { 'x-csrf-token': owner.csrf },
      body: { label: 'Bad scope', scopes: [scope] },
    });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.code, 'unsupported_scope');
  }

  // Owner creates the default read key.
  const created = await req('POST', '/api/keys', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: { label: 'slava-work-agent' },
  });
  assert.equal(created.status, 201, created.text);
  assert.match(created.headers.get('cache-control'), /no-store/);
  assert.match(created.json.key, /^tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}$/);
  assert.equal(created.json.api_key.prefix, created.json.key.slice(0, 12));
  assert.equal(created.json.api_key.label, 'slava-work-agent');
  assert.deepEqual(created.json.api_key.scopes, ['workforce:read']);
  assert.equal(created.json.api_key.created_by, 'keyowner@example.com');
  assert.ok(created.json.api_key.id);
  assert.equal(created.json.api_key.key_hash, undefined);

  // Store holds only the hash; list never exposes plaintext or hash.
  const stored = (await store.listApiKeys('ws_keyed')).find((k) => k.id === created.json.api_key.id);
  assert.equal(stored.key_hash, crypto.createHash('sha256').update(created.json.key).digest('hex'));
  assert.notEqual(stored.key_hash, created.json.key);
  const list = await req('GET', '/api/keys', { cookie: owner.cookie });
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 1);
  assert.equal(list.json.keys[0].id, created.json.api_key.id);
  assert.equal(list.json.keys[0].prefix, created.json.api_key.prefix);
  assert.equal(list.json.keys[0].key_hash, undefined);
  assert.ok(!list.text.includes(created.json.key));
  assert.ok(!list.text.includes(stored.key_hash));

  // Admin can create; sync scope auto-requires read and stays canonical.
  const sync = await req('POST', '/api/keys', {
    cookie: admin.cookie,
    headers: { 'x-csrf-token': admin.csrf },
    body: { label: 'sync key', scopes: ['workforce:sync'] },
  });
  assert.equal(sync.status, 201, sync.text);
  assert.deepEqual(sync.json.api_key.scopes, ['workforce:read', 'workforce:sync']);

  // Revoke is idempotent and cross-workspace ids 404.
  const del = await req('DELETE', `/api/keys/${created.json.api_key.id}`, {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
  });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.ok, true);
  assert.ok(del.json.revoked_at);
  const delAgain = await req('DELETE', `/api/keys/${created.json.api_key.id}`, {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
  });
  assert.equal(delAgain.status, 200, delAgain.text);
  assert.equal(delAgain.json.revoked_at, del.json.revoked_at);

  const otherOwner = await ssoLogin('owner', {
    sub: 'sub_other_owner', email: 'otherowner@example.com', workspaceId: 'ws_other', workspaceSlug: 'other',
  });
  const crossRevoke = await req('DELETE', `/api/keys/${sync.json.api_key.id}`, {
    cookie: otherOwner.cookie,
    headers: { 'x-csrf-token': otherOwner.csrf },
  });
  assert.equal(crossRevoke.status, 404, crossRevoke.text);

  // Rotate revokes the old key and mints a replacement with the same label/scopes.
  const rotated = await req('POST', `/api/keys/${sync.json.api_key.id}/rotate`, {
    cookie: admin.cookie,
    headers: { 'x-csrf-token': admin.csrf },
  });
  assert.equal(rotated.status, 201, rotated.text);
  assert.notEqual(rotated.json.key, sync.json.key);
  assert.equal(rotated.json.api_key.label, 'sync key');
  assert.deepEqual(rotated.json.api_key.scopes, ['workforce:read', 'workforce:sync']);
  const oldCall = await mcp(sync.json.key, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(oldCall.status, 401, oldCall.text);
  const newCall = await mcp(rotated.json.key, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(newCall.status, 200, newCall.text);

  // Keep the replacement for later scope checks.
  globalThis.__syncKey = rotated.json.key;
  globalThis.__syncKeyId = rotated.json.api_key.id;
  globalThis.__otherOwner = otherOwner;
});

test('keys page: nav link, generate form, show-once box, metadata-only reload, revoke, role gate', async () => {
  const page = await req('GET', '/w/workforce/keys', { cookie: owner.cookie });
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes('Keys'));
  assert.match(page.text, /href="\/w\/workforce\/keys"[^>]*aria-current="page"/);
  assert.match(page.text, /name="label"/);
  assert.match(page.text, /name="scopes" value="workforce:read" checked/);
  assert.match(page.text, /name="scopes" value="workforce:sync"/);
  assert.match(page.text, /M1 sync\/write tools; read-only today/);

  // Viewer/manager get the 403 message page and no Keys nav link on the org page.
  for (const who of [viewer, manager]) {
    const denied = await req('GET', '/w/workforce/keys', { cookie: who.cookie });
    assert.equal(denied.status, 403, denied.text);
    assert.ok(denied.text.includes('Only workspace owners or admins can manage keys.'));
    const orgPage = await req('GET', '/w/workforce/', { cookie: who.cookie });
    const orgNav = (orgPage.text.match(/<nav class="site-tabs"[\s\S]*?<\/nav>/) || [''])[0];
    assert.ok(!orgNav.includes('href="/w/workforce/keys"'));
    assert.ok(orgPage.text.includes('href="/w/workforce/keys"'), 'callout still points read-only members to Keys');
  }

  // Missing CSRF form post is rejected.
  const noCsrf = await req('POST', '/w/workforce/keys', {
    cookie: owner.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ label: 'no csrf' }).toString(),
  });
  assert.equal(noCsrf.status, 403, noCsrf.text);

  const created = await req('POST', '/w/workforce/keys', {
    cookie: owner.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      _csrf: owner.csrf, label: 'slava-work-agent',
    }).toString() + '&scopes=workforce%3Aread',
  });
  assert.equal(created.status, 201, created.text);
  assert.match(created.headers.get('cache-control'), /no-store/);
  assert.match(created.text, /data-key-show-once/);
  assert.match(created.text, /Copy now; shown once; stored hashed/);
  const keyMatch = /<code>(tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32})<\/code>/.exec(created.text);
  assert.ok(keyMatch, 'show-once box must include the plaintext key in a code element');
  const plaintext = keyMatch[1];

  const reload = await req('GET', '/w/workforce/keys', { cookie: owner.cookie });
  assert.equal(reload.status, 200, reload.text);
  assert.ok(!reload.text.includes(plaintext), 'reload must never show plaintext');
  assert.ok(reload.text.includes(plaintext.slice(0, 12)));
  assert.ok(reload.text.includes('slava-work-agent'));

  // MCP works with the UI-created key.
  const who = await mcp(plaintext, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
  assert.equal(who.status, 200, who.text);
  const whoPayload = JSON.parse(who.json.result.content[0].text);
  assert.equal(whoPayload.prefix, plaintext.slice(0, 12));
  assert.equal(whoPayload.label, 'slava-work-agent');
  assert.equal(whoPayload.workspace.slug, 'workforce');
  assert.equal(whoPayload.auth, 'workspace_key');

  // Revoke via UI form, then the key is immediately rejected.
  const keyRow = (await store.listApiKeys('ws_keyed')).find((k) => k.prefix === plaintext.slice(0, 12));
  const revoke = await req('POST', `/w/workforce/keys/${keyRow.id}/revoke`, {
    cookie: owner.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: owner.csrf }).toString(),
  });
  assert.equal(revoke.status, 303, revoke.text);
  assert.equal(revoke.location, '/w/workforce/keys');
  const afterRevoke = await mcp(plaintext, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(afterRevoke.status, 401, afterRevoke.text);
});

test('MCP auth: 401 with WWW-Authenticate, no cookies, GET 405, protocol negotiation, Antigravity sequence', async () => {
  const created = await req('POST', '/api/keys', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: { label: 'mcp-read', scopes: ['workforce:read'] },
  });
  assert.equal(created.status, 201, created.text);
  const key = created.json.key;

  // Missing bearer -> 401.
  const missing = await req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(missing.status, 401, missing.text);
  assert.match(missing.headers.get('www-authenticate'), /^Bearer realm="workforce"/);
  assert.match(missing.headers.get('www-authenticate'), /resource_metadata="http:\/\/crew\.test\/\.well-known\/oauth-protected-resource"/);
  assert.equal(missing.headers.get('set-cookie'), null);

  // Bad and unknown-prefix tokens -> 401.
  for (const bad of ['tnn_bad', 'tnn_AAAAAAAA_' + 'A'.repeat(32)]) {
    const res = await mcp(bad, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(res.status, 401, res.text);
    assert.match(res.headers.get('www-authenticate'), /^Bearer realm="workforce"/);
    assert.match(res.headers.get('www-authenticate'), /resource_metadata=/);
  }

  // A session cookie alone on /mcp is 401.
  const cookieOnly = await req('POST', '/mcp', {
    cookie: owner.cookie,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(cookieOnly.status, 401, cookieOnly.text);

  // GET /mcp is 405.
  const get = await req('GET', '/mcp', { headers: { authorization: `Bearer ${key}` } });
  assert.equal(get.status, 405, get.text);

  // initialize: real supported protocol version, never echoes an arbitrary string.
  const init = await mcp(key, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '1' } },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(init.headers.get('set-cookie'), null);
  assert.equal(init.headers.get('mcp-session-id'), null);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.capabilities, { tools: {} });
  assert.equal(init.json.result.serverInfo.name, 'tenon-workforce');

  const initBogus = await mcp(key, {
    jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 'WF-MVP-03' },
  });
  assert.equal(initBogus.json.result.protocolVersion, '2025-06-18');

  const initOld = await mcp(key, {
    jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-03-26' },
  });
  assert.equal(initOld.json.result.protocolVersion, '2025-03-26');

  // notifications/initialized -> 202 empty.
  const notif = await mcp(key, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202, notif.text);
  assert.equal(notif.text, '');

  // ping works.
  const ping = await mcp(key, { jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.equal(ping.status, 200, ping.text);
  assert.deepEqual(ping.json.result, {});

  // Antigravity-style sequence: initialize 2025-06-18 -> tools/list -> tools/call get_org_snapshot.
  const list = await mcp(key, { jsonrpc: '2.0', id: 5, method: 'tools/list' });
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.result.tools.map((t) => t.name).sort(), [
    'get_change_feed', 'get_org_snapshot', 'get_sync_status', 'whoami',
  ]);
  for (const tool of list.json.result.tools) assert.equal(tool.scope, undefined);

  const snapRes = await mcp(key, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'get_org_snapshot', arguments: {} },
  });
  assert.equal(snapRes.status, 200, snapRes.text);
  const snap = JSON.parse(snapRes.json.result.content[0].text);
  assert.equal(snap.org.name, 'Tenon Crew');
  assert.equal(snap.teams.length, 3);
  assert.equal(snap.positions.length, 6);
  assert.equal(snap.employees.length, 6);
  assert.equal(snap.reporting_edges.length, 2);
  for (const edge of snap.reporting_edges) {
    assert.ok(edge.effective_to === null || edge.effective_to === undefined);
  }
  const ada = snap.employees.find((e) => e.id === 'emp_ada');
  assert.ok(ada);
  for (const field of [
    'id', 'display_name', 'title', 'role_key', 'agent_handle', 'team_id', 'position_id',
    'reports_to_employee_id', 'manager_employee_id', 'program', 'model', 'tools',
    'instructions', 'state',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(ada, field), `employee missing ${field}`);
  }
  assert.ok(snap.cursor);
  assert.ok(snap.version);
  assert.ok(snap.generated_at);

  // Change feed: null cursor returns rows; paging cursor advances; limit clamps.
  const feed = await mcp(key, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'get_change_feed', arguments: {} },
  });
  assert.equal(feed.status, 200, feed.text);
  const feedPayload = JSON.parse(feed.json.result.content[0].text);
  assert.ok(Array.isArray(feedPayload.changes));
  assert.ok(feedPayload.changes.length >= 1);
  assert.ok(feedPayload.changes[0].change_id);
  assert.ok(feedPayload.next_cursor);
  assert.equal(typeof feedPayload.has_more, 'boolean');

  const page1 = await mcp(key, {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'get_change_feed', arguments: { limit: 1 } },
  });
  const p1 = JSON.parse(page1.json.result.content[0].text);
  assert.equal(p1.changes.length, 1);
  assert.equal(p1.has_more, true);
  const page2 = await mcp(key, {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'get_change_feed', arguments: { cursor: p1.next_cursor, limit: 1 } },
  });
  const p2 = JSON.parse(page2.json.result.content[0].text);
  assert.notEqual(p2.changes[0].change_id, p1.changes[0].change_id);

  // Sync status shape.
  const status = await mcp(key, {
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'get_sync_status', arguments: {} },
  });
  assert.equal(status.status, 200, status.text);
  const statusPayload = JSON.parse(status.json.result.content[0].text);
  for (const field of ['last_synced_at', 'stale', 'pending_changes', 'drift_count', 'alerts', 'version']) {
    assert.ok(Object.prototype.hasOwnProperty.call(statusPayload, field), `sync status missing ${field}`);
  }
  assert.equal(typeof statusPayload.stale, 'boolean');

  // last_used_at is touched at most once per 60 seconds.
  const rowBefore = (await store.listApiKeys('ws_keyed')).find((k) => k.prefix === key.slice(0, 12));
  assert.ok(rowBefore.last_used_at);
  await mcp(key, { jsonrpc: '2.0', id: 11, method: 'ping' });
  await mcp(key, { jsonrpc: '2.0', id: 12, method: 'ping' });
  const rowAfter = (await store.listApiKeys('ws_keyed')).find((k) => k.prefix === key.slice(0, 12));
  assert.equal(rowAfter.last_used_at, rowBefore.last_used_at);

  globalThis.__readKey = key;
});

test('MCP scope and workspace isolation: read-only sees no write tools, insufficient_scope 403, cross-workspace 404', async () => {
  const readKey = globalThis.__readKey;
  const syncKey = globalThis.__syncKey;

  // M1: a sync key lists all six tools; a read key lists only the four read tools.
  const syncList = await mcp(syncKey, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(syncList.status, 200, syncList.text);
  assert.deepEqual(syncList.json.result.tools.map((t) => t.name).sort(), [
    'get_change_feed', 'get_org_snapshot', 'get_sync_status', 'report_usage', 'submit_sync_report', 'whoami',
  ]);

  // Read-only key calling a write tool is refused with 403 -32003 + WWW-Authenticate.
  const denied = await mcp(readKey, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'submit_sync_report', arguments: {} },
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.error.code, -32003);
  assert.equal(denied.json.error.message, 'insufficient_scope');
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="workforce:sync"');
  assert.equal(denied.headers.get('set-cookie'), null);

  // M1: the sync key can call the write tool; missing report_id is an invalid-params error.
  const missingReportId = await mcp(syncKey, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'submit_sync_report', arguments: {} },
  });
  assert.equal(missingReportId.status, 200, missingReportId.text);
  assert.ok(missingReportId.json.error);
  assert.match(missingReportId.json.error.message, /report_id/i);

  // Cross-workspace selector must look nonexistent (404), never reveal existence.
  const cross = await mcp(readKey, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'get_org_snapshot', arguments: { workspace_id: 'ws_other' } },
  });
  assert.equal(cross.status, 404, cross.text);
  assert.equal(cross.headers.get('set-cookie'), null);

  // Matching workspace_id is accepted.
  const same = await mcp(readKey, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'get_org_snapshot', arguments: { workspace_id: 'ws_keyed' } },
  });
  assert.equal(same.status, 200, same.text);
  const snap = JSON.parse(same.json.result.content[0].text);
  assert.equal(snap.org.name, 'Tenon Crew');
  assert.ok(!JSON.stringify(snap).includes('Other Crew Org'));

  // A workspace B key sees only B.
  const otherKeyRes = await req('POST', '/api/keys', {
    cookie: globalThis.__otherOwner.cookie,
    headers: { 'x-csrf-token': globalThis.__otherOwner.csrf },
    body: { label: 'other-key' },
  });
  assert.equal(otherKeyRes.status, 201, otherKeyRes.text);
  const otherSnap = await mcp(otherKeyRes.json.key, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'get_org_snapshot', arguments: {} },
  });
  assert.equal(otherSnap.status, 200, otherSnap.text);
  const otherPayload = JSON.parse(otherSnap.json.result.content[0].text);
  assert.equal(otherPayload.org.name, 'Other Crew Org');
  assert.ok(!JSON.stringify(otherPayload).includes('Tenon Crew'));
  const crossBack = await mcp(otherKeyRes.json.key, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'get_org_snapshot', arguments: { workspace_id: 'ws_keyed' } },
  });
  assert.equal(crossBack.status, 404, crossBack.text);
});

test('audit: key lifecycle rows and one row per MCP tools/call, no key material or raw payload', async () => {
  const before = await store.listAuditEvents('ws_keyed', { limit: 1000 });
  const actions = new Set(before.map((e) => e.action));
  assert.ok(actions.has('key.create'));
  assert.ok(actions.has('key.revoke'));
  assert.ok(actions.has('key.rotate'));
  assert.ok(actions.has('mcp.tools/call'));

  const mcpRows = before.filter((e) => e.action === 'mcp.tools/call');
  assert.ok(mcpRows.length >= 5);
  for (const row of mcpRows) {
    assert.match(row.actor, /^key:tnn_[A-Za-z0-9]{8}$/);
    assert.ok(row.tool);
    assert.ok(row.outcome);
    assert.ok(row.request_id);
    assert.ok(row.ip);
    assert.match(row.args_digest, /^[0-9a-f]{64}$/);
    assert.ok(row.created_at);
  }
  const insufficient = mcpRows.find((e) => e.tool === 'submit_sync_report' && e.outcome === 'insufficient_scope');
  assert.ok(insufficient, 'insufficient_scope tool call must be audited');
  const notFound = mcpRows.find((e) => e.outcome === 'not_found');
  assert.ok(notFound, 'cross-workspace 404 call must be audited');

  const serialized = JSON.stringify(before);
  for (const key of [globalThis.__readKey, globalThis.__syncKey]) {
    assert.ok(!serialized.includes(key), 'audit must never contain key plaintext');
    assert.ok(!serialized.includes(crypto.createHash('sha256').update(key).digest('hex')), 'audit must never contain key hash');
  }
  // Raw snapshot payload must not be in audit rows; only the digest.
  assert.ok(!serialized.includes('"instructions"'));
});

test('REST GET /api/sync/org: bearer-only, snapshot + change feed, no cookies, 401 without key', async () => {
  const key = globalThis.__readKey;
  const noKey = await req('GET', '/api/sync/org');
  assert.equal(noKey.status, 401, noKey.text);
  assert.match(noKey.headers.get('www-authenticate'), /^Bearer realm="workforce"/);
  assert.match(noKey.headers.get('www-authenticate'), /resource_metadata=/);

  const cookieOnly = await req('GET', '/api/sync/org', { cookie: owner.cookie });
  assert.equal(cookieOnly.status, 401, cookieOnly.text);

  const snapRes = await req('GET', '/api/sync/org', {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(snapRes.status, 200, snapRes.text);
  assert.equal(snapRes.headers.get('set-cookie'), null);
  assert.equal(snapRes.json.org.name, 'Tenon Crew');
  assert.equal(snapRes.json.employees.length, 6);
  assert.equal(snapRes.json.reporting_edges.length, 2);
  assert.deepEqual(snapRes.json.changes, []);
  assert.ok(snapRes.json.cursor);
  assert.ok(snapRes.json.next_cursor);
  assert.equal(snapRes.json.has_more, false);

  const feed = await req('GET', `/api/sync/org?since=${encodeURIComponent(encodeCursor(0))}&limit=1`, {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(feed.status, 200, feed.text);
  assert.ok(Array.isArray(feed.json.changes));
  assert.equal(feed.json.changes.length, 1);
  assert.equal(feed.json.has_more, true);

  const atLatest = await req('GET', `/api/sync/org?since=${encodeURIComponent(snapRes.json.cursor)}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(atLatest.status, 200, atLatest.text);
  assert.deepEqual(atLatest.json.changes, []);
  assert.equal(atLatest.json.has_more, false);

  // A key cannot open session routes.
  const sessionWithKey = await req('GET', '/api/session', {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(sessionWithKey.status, 401, sessionWithKey.text);
});

test('public surfaces stay untouched and unpublished', async () => {
  const crew = await req('GET', '/public/orgs/tenon-crew');
  assert.equal(crew.status, 404, crew.text);
  const list = await req('GET', '/public/orgs');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 0);
  // Public MCP still works anonymously and exposes only its two public tools.
  const init = await req('POST', '/public/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  });
  assert.equal(init.status, 200, init.text);
  const tools = await req('POST', '/public/mcp', { body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert.deepEqual(tools.json.result.tools.map((t) => t.name).sort(), ['get_public_org', 'list_public_orgs']);
  // The public denylist still rejects tnn_.
  const { assertPublicPayloadClean } = await import('../lib/workforce-public.mjs');
  assert.throws(() => assertPublicPayloadClean({ key: globalThis.__readKey }), /denylist/);
});
