// SEC-02: Workforce API key auth rejects a workspace marked purging (written by
// Spaces into the shared workspace doc). Mirrors
// tests/spaces-m06-tenon-keyauth.test.mjs for the Workforce surface.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-workforce-keyauth-'));
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-workforce-keyauth-session-secret-0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://127.0.0.1';
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
process.env.WORKFORCE_WEBHOOK_INTERVAL_MS = '3600000';
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function seedWorkspaceWithKey(id) {
  await store.createWorkspace({
    id, name: 'Key Auth WF', slug: id.replace(/_/g, '-'), createdBy: 'seed',
  });
  const generated = generateApiKey();
  await store.createApiKey({
    id: `key_${id}`, workspaceId: id, keyHash: generated.keyHash,
    prefix: generated.prefix, label: 'k', createdBy: 'seed', now: new Date().toISOString(),
  });
  return generated;
}

function markPurging(id) {
  store.db.prepare('UPDATE workspaces SET purging_at = ? WHERE id = ?')
    .run(new Date().toISOString(), id);
}

test('SEC-02: Workforce key auth rejects /api/sync/org while the workspace is purging', async () => {
  const id = 'ws_wf_keyauth_sync';
  const generated = await seedWorkspaceWithKey(id);
  const ok = await req('GET', '/api/sync/org', {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(ok.status, 200, ok.text);
  markPurging(id);
  const denied = await req('GET', '/api/sync/org', {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(denied.status, 401, denied.text);
});

test('SEC-02: Workforce key auth rejects /mcp while the workspace is purging', async () => {
  const id = 'ws_wf_keyauth_mcp';
  const generated = await seedWorkspaceWithKey(id);
  const message = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  };
  const headers = {
    authorization: `Bearer ${generated.key}`,
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
  };
  const ok = await req('POST', '/mcp', { headers, body: message });
  assert.equal(ok.status, 200, ok.text);
  markPurging(id);
  const denied = await req('POST', '/mcp', { headers, body: message });
  assert.equal(denied.status, 401, denied.text);
});
