import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-public-auth-'));
const SERVICE_TOKEN_KEY = 'test-workforce-public-auth-service-token-key-0123456789';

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
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(role, { sub, email, workspaceId, workspaceSlug, workspaceName = 'Crew Workspace' }) {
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

test('hosted auth boundary: anon API 401, viewer/manager cannot publish, owner can, unpublish immediate', async () => {
  const owner = await ssoLogin('owner', {
    sub: 'sub_pub_owner', email: 'owner@example.com', workspaceId: 'ws_pub', workspaceSlug: 'pub-crew',
  });
  const workspaceId = owner.workspace.id;
  assert.equal(owner.session.role, 'owner');

  // Anonymous /api/* stays 401.
  for (const pathname of ['/api/org', '/api/employees', '/api/org/publication', '/api/session']) {
    const anon = await req('GET', pathname);
    assert.equal(anon.status, 401, `${pathname}: ${anon.text}`);
  }

  // Owner write requires CSRF.
  const noCsrf = await req('POST', '/api/org/publication', { cookie: owner.cookie, body: { slug: 'pub-crew' } });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  assert.equal(noCsrf.json.code, 'csrf');

  // Viewer can read publication state but cannot publish or unpublish.
  const viewer = await ssoLogin('viewer', {
    sub: 'sub_pub_viewer', email: 'viewer@example.com', workspaceId, workspaceSlug: 'pub-crew',
  });
  assert.equal(viewer.session.role, 'viewer');
  const viewerGet = await req('GET', '/api/org/publication', { cookie: viewer.cookie });
  assert.equal(viewerGet.status, 200, viewerGet.text);
  assert.equal(viewerGet.json.publication, null);
  const viewerPost = await req('POST', '/api/org/publication', {
    cookie: viewer.cookie,
    headers: { 'x-csrf-token': viewer.csrf },
    body: { slug: 'pub-crew' },
  });
  assert.equal(viewerPost.status, 403, viewerPost.text);
  const viewerDelete = await req('DELETE', '/api/org/publication', {
    cookie: viewer.cookie,
    headers: { 'x-csrf-token': viewer.csrf },
  });
  assert.equal(viewerDelete.status, 403, viewerDelete.text);

  // Manager also cannot publish (owner/admin only).
  const manager = await ssoLogin('manager', {
    sub: 'sub_pub_manager', email: 'manager@example.com', workspaceId, workspaceSlug: 'pub-crew',
  });
  assert.equal(manager.session.role, 'manager');
  const managerPost = await req('POST', '/api/org/publication', {
    cookie: manager.cookie,
    headers: { 'x-csrf-token': manager.csrf },
    body: { slug: 'pub-crew' },
  });
  assert.equal(managerPost.status, 403, managerPost.text);
  assert.equal(managerPost.json.code, 'owner_admin_only');
  const managerDelete = await req('DELETE', '/api/org/publication', {
    cookie: manager.cookie,
    headers: { 'x-csrf-token': manager.csrf },
  });
  assert.equal(managerDelete.status, 403, managerDelete.text);

  // Owner publishes with CSRF.
  const publish = await req('POST', '/api/org/publication', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: { slug: 'pub-crew' },
  });
  assert.equal(publish.status, 201, publish.text);
  assert.equal(publish.json.publication.slug, 'pub-crew');
  assert.equal(publish.json.publication.url, 'http://crew.test/public/orgs/pub-crew');

  // Public read and public MCP are anonymous.
  const pub = await req('GET', '/public/orgs/pub-crew');
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.json.slug, 'pub-crew');
  assert.equal(pub.headers.get('set-cookie'), null);
  assert.equal(pub.headers.get('access-control-allow-origin'), '*');

  const mcpInit = await req('POST', '/public/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  });
  assert.equal(mcpInit.status, 200, mcpInit.text);
  assert.equal(mcpInit.json.result.serverInfo.name, 'tenon-workforce-public');
  assert.equal((await req('GET', '/public/mcp')).status, 405);

  // Unpublish requires CSRF and takes effect immediately.
  const delNoCsrf = await req('DELETE', '/api/org/publication', { cookie: owner.cookie });
  assert.equal(delNoCsrf.status, 403, delNoCsrf.text);
  const del = await req('DELETE', '/api/org/publication', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
  });
  assert.equal(del.status, 200, del.text);
  assert.deepEqual(del.json, { ok: true });
  assert.equal((await req('GET', '/public/orgs/pub-crew')).status, 404);
  const mcpMissing = await req('POST', '/public/mcp', {
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_public_org', arguments: { slug: 'pub-crew' } } },
  });
  assert.equal(mcpMissing.json.result.isError, true);
});
