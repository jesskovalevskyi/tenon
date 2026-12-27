import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  randomToken,
  hashSessionId,
  buildSessionCookieValue,
  generateApiKey,
} from '../lib/auth.mjs';

// One shared SQLite database for both services: this mirrors production where the
// Tenon task service and Workforce share workspace identity. Key namespaces must not.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-keyed-isolation-'));
const dbPath = path.join(tmpDir, 'shared.sqlite');
const TENON_SESSION_SECRET = 'tenon-isolation-session-secret-0123456789abcdef';
const WF_SESSION_SECRET = 'wf-isolation-session-secret-0123456789abcdef0123456789';

process.env.TASKS_DB = dbPath;
process.env.WORKFORCE_DB = dbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.WORKFORCE_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = TENON_SESSION_SECRET;
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = WF_SESSION_SECRET;
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
delete process.env.TENON_ALLOWED_EMAILS;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.TENON_SURFACE;
delete process.env.WORKFORCE_SURFACE;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server: tenonServer, store: tenonStore } = await import('../server.mjs');
// Both services share one SQLite file; give Workforce's default workspace a
// non-conflicting slug before its ensureDefaultWorkspace runs.
await tenonStore.createWorkspace({
  id: 'wf_default', name: 'Default', slug: 'wf-default', createdBy: 'system',
});
const { server: wfServer, store: wfStore } = await import('../workforce/server.mjs');
if (!tenonServer.listening) await once(tenonServer, 'listening');
if (!wfServer.listening) await once(wfServer, 'listening');
const tenonBase = `http://127.0.0.1:${tenonServer.address().port}`;
const wfBase = `http://127.0.0.1:${wfServer.address().port}`;

after(async () => {
  tenonServer.closeAllConnections?.();
  wfServer.closeAllConnections?.();
  await new Promise((resolve) => tenonServer.close(resolve));
  await new Promise((resolve) => wfServer.close(resolve));
  try { await tenonStore.close(); } catch { /* ignore */ }
  try { await wfStore.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(base, method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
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
  return { status: res.status, headers: res.headers, text, json, location: res.headers.get('location') };
}

test('Workforce keys and Tenon task keys are isolated namespaces across API, MCP and UI', async () => {
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const user = await tenonStore.upsertUser({
    googleSub: 'sub_isolation', email: 'isolation@example.com', name: 'Isolation', now,
  });
  await tenonStore.createWorkspace({
    id: 'ws_isolation', name: 'Isolation', slug: 'workforce', createdBy: 'test', ownerUserId: user.id, now,
  });

  // Sessions for each service (separate session tables and cookie secrets).
  const tenonSid = randomToken(32);
  await tenonStore.createSession({
    idHash: hashSessionId(tenonSid), userId: user.id, csrfToken: 'csrf-tenon',
    createdAt: now, expiresAt: future,
  });
  const tenonCookie = `__Host-tenon_session=${buildSessionCookieValue(tenonSid, TENON_SESSION_SECRET)}`;
  const wfSid = randomToken(32);
  await wfStore.createSession({
    idHash: hashSessionId(wfSid), userId: user.id, csrfToken: 'csrf-wf',
    createdAt: now, expiresAt: future,
  });
  const wfCookie = `__Host-wf_session=${buildSessionCookieValue(wfSid, WF_SESSION_SECRET)}`;

  // Create a Workforce key through the Workforce API.
  const wfKeyRes = await req(wfBase, 'POST', '/api/keys', {
    cookie: wfCookie,
    headers: { 'x-csrf-token': 'csrf-wf' },
    body: { label: 'wf-isolation-key' },
  });
  assert.equal(wfKeyRes.status, 201, wfKeyRes.text);
  const wfKey = wfKeyRes.json.key;
  const wfPrefix = wfKey.slice(0, 12);

  // Create a Tenon task key in the same workspace through the Tenon store.
  const tenonGen = generateApiKey();
  await tenonStore.createApiKey({
    id: 'key_tenon_isolation', workspaceId: 'ws_isolation', keyHash: tenonGen.keyHash,
    prefix: tenonGen.prefix, label: 'tenon-isolation-key', createdBy: 'isolation@example.com', now,
  });
  const tenonKey = tenonGen.key;
  const tenonPrefix = tenonGen.prefix;

  // Physical separation: each table holds only its own product's key.
  const tenonTableKeys = tenonStore.db.prepare('SELECT prefix, label FROM api_keys WHERE workspace_id = ?').all('ws_isolation');
  assert.deepEqual(tenonTableKeys.map((k) => k.prefix), [tenonPrefix]);
  const wfTableKeys = wfStore.db.prepare('SELECT prefix, label FROM workforce_api_keys WHERE workspace_id = ?').all('ws_isolation');
  assert.deepEqual(wfTableKeys.map((k) => k.prefix), [wfPrefix]);

  // A Workforce read key must get 401 on the Tenon task API (reads and writes).
  const wfOnTenonRead = await req(tenonBase, 'GET', '/api/queue', {
    headers: { authorization: `Bearer ${wfKey}` },
  });
  assert.equal(wfOnTenonRead.status, 401, wfOnTenonRead.text);
  const wfOnTenonGoals = await req(tenonBase, 'GET', '/api/goals', {
    headers: { authorization: `Bearer ${wfKey}` },
  });
  assert.equal(wfOnTenonGoals.status, 401, wfOnTenonGoals.text);
  const wfOnTenonWrite = await req(tenonBase, 'POST', '/api/tasks', {
    headers: { authorization: `Bearer ${wfKey}` },
    body: { title: 'Workforce key must not create a Tenon task', owner_agent: 'qa' },
  });
  assert.equal(wfOnTenonWrite.status, 401, wfOnTenonWrite.text);

  // Sanity: the Tenon task API still accepts its own key.
  const tenonOnTenon = await req(tenonBase, 'GET', '/api/queue', {
    headers: { authorization: `Bearer ${tenonKey}` },
  });
  assert.equal(tenonOnTenon.status, 200, tenonOnTenon.text);

  // A Tenon task key must get 401 on Workforce /mcp and /api/keys.
  const tenonOnWfMcp = await req(wfBase, 'POST', '/mcp', {
    headers: {
      authorization: `Bearer ${tenonKey}`,
      accept: 'application/json, text/event-stream',
    },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(tenonOnWfMcp.status, 401, tenonOnWfMcp.text);
  assert.match(tenonOnWfMcp.headers.get('www-authenticate'), /^Bearer realm="workforce"/);
  assert.match(tenonOnWfMcp.headers.get('www-authenticate'), /resource_metadata=/);
  const tenonOnWfKeys = await req(wfBase, 'GET', '/api/keys', {
    headers: { authorization: `Bearer ${tenonKey}` },
  });
  assert.equal(tenonOnWfKeys.status, 401, tenonOnWfKeys.text);
  const tenonOnWfSyncOrg = await req(wfBase, 'GET', '/api/sync/org', {
    headers: { authorization: `Bearer ${tenonKey}` },
  });
  assert.equal(tenonOnWfSyncOrg.status, 401, tenonOnWfSyncOrg.text);

  // Sanity: Workforce MCP still accepts its own key.
  const wfOnWfMcp = await req(wfBase, 'POST', '/mcp', {
    headers: { authorization: `Bearer ${wfKey}`, accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(wfOnWfMcp.status, 200, wfOnWfMcp.text);

  // Tenon keys UI lists only Tenon keys; Workforce Keys page lists only Workforce keys.
  const tenonUi = await req(tenonBase, 'GET', '/w/workforce/settings/keys', { cookie: tenonCookie });
  assert.equal(tenonUi.status, 200, tenonUi.text);
  assert.ok(tenonUi.text.includes('tenon-isolation-key'));
  assert.ok(tenonUi.text.includes(tenonPrefix));
  assert.ok(!tenonUi.text.includes('wf-isolation-key'));
  assert.ok(!tenonUi.text.includes(wfPrefix));

  const wfUi = await req(wfBase, 'GET', '/w/workforce/keys', { cookie: wfCookie });
  assert.equal(wfUi.status, 200, wfUi.text);
  assert.ok(wfUi.text.includes('wf-isolation-key'));
  assert.ok(wfUi.text.includes(wfPrefix));
  assert.ok(!wfUi.text.includes('tenon-isolation-key'));
  assert.ok(!wfUi.text.includes(tenonPrefix));
});
